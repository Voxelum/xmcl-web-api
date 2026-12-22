package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"syscall"
	"time"
)

const maxSnapshotBytes = 5000 << 20

var errBlobMissing = errors.New("snapshot blob verification failed")
var errExpired = errors.New("snapshot upload grant rejected")

type contextWriter struct {
	ctx context.Context
	f   *os.File
}

func (w contextWriter) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	return w.f.Write(p)
}

func (a *Agent) stopping(parent context.Context, reason string, failed bool) {
	ctx, cancel := context.WithTimeout(parent, controlBudget)
	defer cancel()
	payload := map[string]any{"stopReason": reason}
	if failed {
		payload["saveFailed"] = true
	}
	if a.postAuthedJSON(ctx, "/internal/dedicated-v1/stopping", payload, nil) != nil {
		log.Printf("[agent] stopping notification not confirmed (saveFailed=%t)", failed)
	}
}

func (a *Agent) finish(reason string, exclude, unsafe bool) (err error) {
	outer, release := context.WithTimeout(context.Background(), 20*time.Minute)
	defer release()
	ctx, cancel := context.WithTimeout(outer, 20*time.Minute-3*time.Second)
	defer cancel()
	notified := make(chan struct{})
	go func() { defer close(notified); a.stopping(ctx, reason, false) }()
	defer func() {
		<-notified
		if err != nil {
			a.stopping(outer, reason, true)
		}
	}()
	clean, err := a.stopMinecraftGracefully()
	if err != nil {
		return err
	}
	if reason == "process_exited" {
		diag, done := context.WithTimeout(ctx, 10*time.Second)
		_ = a.reportDiagnostics(diag, reason)
		done()
	}
	recovery := unsafe || !clean || reason == "process_exited"
	if err = a.saveAndCommitSnapshot(ctx, reason, exclude, recovery); err != nil {
		return fmt.Errorf("snapshot not confirmed: %w", err)
	}

	return nil
}

// Only Wait (not successful signal delivery) establishes that files are quiescent.
func (a *Agent) stopMinecraftGracefully() (bool, error) {
	// At most 2x3s writes + 15s flush + 180s stop + 15s TERM + 10s kill
	// confirmation, leaving >16m within finish for archive and publication.
	return a.stopWithGrace(15*time.Second, 3*time.Minute, 15*time.Second)
}

func (a *Agent) stopWithGrace(flushWait, grace, term time.Duration) (bool, error) {
	started := time.Now()
	a.mu.Lock()
	if a.mcExited {
		a.mu.Unlock()
		return false, nil
	}
	confirmed := make(chan struct{}, 1)
	a.saveConfirmed = confirmed
	a.flushStarted = false
	a.flushAfter = time.Now()
	a.mu.Unlock()
	flushSent := a.sendBounded(context.Background(), "save-all flush")
	flushed := false
	select {
	case <-confirmed:
		flushed = flushSent
	case <-a.exited:
		return false, nil
	case <-time.After(flushWait):
	}
	stopSent := a.sendBounded(context.Background(), "stop")
	log.Printf("[agent] shutdown flush_sent=%t confirmed=%t stop_sent=%t elapsed_ms=%d grace_ms=%d", flushSent, flushed, stopSent, time.Since(started).Milliseconds(), grace.Milliseconds())
	select {
	case <-a.exited:
		// Wait joined the output copier. Check a late ACK even when both channels are ready.
		if flushSent && !flushed {
			select {
			case <-confirmed:
				flushed = true
				log.Print("[agent] shutdown late_flush_confirmed=true")
			default:
			}
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		return stopSent && flushed && a.mcExitCode != nil && *a.mcExitCode == 0 && a.mcExitErr == "", nil
	case <-time.After(grace):
	}
	err := a.cmd.Process.Signal(syscall.SIGTERM)
	log.Printf("[agent] shutdown escalation=TERM sent=%t elapsed_ms=%d", err == nil, time.Since(started).Milliseconds())
	select {
	case <-a.exited:
		return false, nil
	case <-time.After(term):
	}
	a.mu.Lock()
	err = a.cmd.Process.Kill()
	a.agentKilled = err == nil
	a.mu.Unlock()
	log.Printf("[agent] shutdown escalation=KILL sent=%t elapsed_ms=%d", err == nil, time.Since(started).Milliseconds())
	select {
	case <-a.exited:
		return false, nil
	case <-time.After(10 * time.Second):
		return false, errors.New("JVM exit not confirmed; refusing live snapshot")
	}
}

func (a *Agent) saveAndCommitSnapshot(ctx context.Context, reason string, exclude, recovery bool) error {
	f, err := os.CreateTemp(a.cfg.WorkDir, "snapshot-*.tar.gz")
	if err != nil {
		return err
	}
	path := f.Name()
	if err = f.Close(); err != nil {
		return err
	}
	hash, size, err := archive(ctx, a.worldDir, path, exclude)
	if err != nil {
		return err
	}
	if size > maxSnapshotBytes {
		return fmt.Errorf("snapshot %d bytes exceeds single PUT limit 5000 MiB", size)
	}
	if err = a.publish(ctx, path, hash, size, reason, recovery); err != nil {
		return err
	}
	if os.Remove(path) != nil {
		log.Print("[agent] confirmed snapshot cleanup failed")
	}
	return nil
}

type commitResult struct {
	OK           bool   `json:"ok"`
	Canonical    string `json:"canonicalRevisionId"`
	Recovery     string `json:"recoveryRevisionId"`
	RecoveryOnly bool   `json:"recoveryOnly"`
}

func (r commitResult) confirms(id string, recovery bool) bool {
	if !r.OK || id == "" || (recovery && !r.RecoveryOnly) {
		return false
	}
	if r.RecoveryOnly {
		return r.Recovery == id && r.Canonical != id
	}
	return r.Canonical == id
}

// Keep the same revision through ambiguous PUT and commit responses. Probe
// commit after a failed PUT: storage may have accepted the whole request.
func (a *Agent) publish(ctx context.Context, path, hash string, size int64, reason string, recovery bool) error {
	const base = "/internal/dedicated-v1/snapshot/"
	payload := map[string]any{"allocationId": a.cfg.AllocationID, "sha256": hash, "sizeBytes": size, "recoveryOnly": recovery, "stopReason": reason}
	var grant SaveUploadGrant
	probe := false
	var putErr error
	delay := time.Second
	for ctx.Err() == nil {
		if grant.RevisionID == "" {
			var g SaveUploadGrant
			if a.postAuthedJSON(ctx, base+"prepare", payload, &g) == nil && g.RevisionID != "" && g.UploadURL != "" {
				if recovery && !g.RecoveryOnly {
					return errors.New("backend did not confirm snapshot protection mode")
				}
				recovery = g.RecoveryOnly
				payload["recoveryOnly"] = recovery
				grant = g
				payload["revisionId"] = g.RevisionID
			} else if ctx.Err() == nil {
				// An enrolled instance may still need the stopping transition. The JVM
				// is already down, so this short retry cannot delay shutdown.
				a.stopping(ctx, reason, false)
			}
		}
		if grant.RevisionID != "" {
			if !probe {
				// Reserve time for verification even on a stalled upload.
				limit := 8 * time.Minute
				if deadline, ok := ctx.Deadline(); ok {
					limit = min(limit, time.Until(deadline)*9/10)
				}
				putCtx, cancel := context.WithTimeout(ctx, limit)
				putErr = a.putSnapshot(putCtx, grant, path, size)
				probe = true
				cancel()
			}
			var result commitResult
			err := a.postAuthedJSON(ctx, base+"commit", payload, &result)
			if err == nil && result.confirms(grant.RevisionID, recovery) {
				log.Printf("[agent] snapshot confirmed (recoveryOnly=%t)", result.RecoveryOnly)
				return nil
			}
			// Do not overwrite a potentially committed blob after a lost response.
			if putErr != nil && errors.Is(err, errBlobMissing) {
				probe = false
				if errors.Is(putErr, errExpired) {
					grant = SaveUploadGrant{}
					delete(payload, "revisionId")
				}
			}
		}
		log.Printf("[agent] snapshot unconfirmed; retry in %s", delay)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
		delay = min(30*time.Second, delay*2)
	}
	return ctx.Err()
}
