package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testAgent(t *testing.T, h http.HandlerFunc) *Agent {
	t.Helper()
	server := httptest.NewServer(h)
	t.Cleanup(server.Close)
	return &Agent{cfg: Config{ControlPlaneURL: server.URL, WorkDir: t.TempDir()}, worldDir: t.TempDir(), httpClient: server.Client(), downloadClient: server.Client()}
}
func TestRecoveryReplay(t *testing.T) {
	var prepare, put, commit atomic.Int32
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upload" {
			if r.Method != "PUT" {
				t.Error("not PUT")
			}
			io.Copy(io.Discard, r.Body)
			put.Add(1)
			http.Error(w, "ambiguous", 502)
			return
		}
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		if filepath.Base(r.URL.Path) == "stopping" {
			return
		}
		if body["stopReason"] != "process_exited" || body["recoveryOnly"] != true {
			t.Error("protection missing")
		}
		switch filepath.Base(r.URL.Path) {
		case "prepare":
			if prepare.Add(1) == 1 {
				http.Error(w, "retry", 503)
				return
			}
			fmt.Fprintf(w, `{"revisionId":"r","uploadUrl":"http://%s/upload?sig=test","recoveryOnly":true}`, r.Host)
		case "commit":
			if body["revisionId"] != "r" {
				t.Error("revision changed")
			}
			switch commit.Add(1) {
			case 1:
				http.Error(w, "snapshot_blob_verification_failed", 409)
			case 2:
				http.Error(w, "lost", 503)
			default:
				fmt.Fprint(w, `{"ok":true,"recoveryRevisionId":"r","recoveryOnly":true}`)
			}
		default:
			t.Error("unexpected route")
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := a.saveAndCommitSnapshot(ctx, "process_exited", false, true); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(a.cfg.WorkDir)
	if len(entries) != 0 || prepare.Load() != 2 || put.Load() != 2 || commit.Load() != 3 {
		t.Fatal("unexpected retries or cleanup")
	}
}
func TestOldBackendRecoveryRefused(t *testing.T) {
	notices := make(chan bool, 2)
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "stopping":
			var b map[string]any
			json.NewDecoder(r.Body).Decode(&b)
			if b["stopReason"] != "signal" {
				t.Error("reason")
			}
			notices <- b["saveFailed"] == true
		case "prepare":
			fmt.Fprintf(w, `{"revisionId":"r","uploadUrl":"http://%s/upload?sig=test"}`, r.Host)
		default:
			t.Error("unsafe upload")
		}
	})
	a.mcExited = true
	err := a.finish("signal", false, false)
	if err == nil || strings.Contains(err.Error(), "sig=test") {
		t.Fatal("expected sanitized failure")
	}
	entries, _ := os.ReadDir(a.cfg.WorkDir)
	if len(entries) != 1 || len(notices) != 2 || <-notices || !<-notices {
		t.Fatal("missing archive or notices")
	}
}
func TestFlushAndWait(t *testing.T) {
	for _, code := range []string{"0", "1"} {
		a := &Agent{cfg: Config{WorkDir: t.TempDir()}, worldDir: t.TempDir(), saveConfirmed: make(chan struct{}, 1)}
		a.saveConfirmed <- struct{}{}
		script := `read cmd; [ "$cmd" = "save-all flush" ] || exit 9
 echo 'server: Saving the game (this may take a moment!)'
 echo 'server: Saved the game'
 read cmd; [ "$cmd" = stop ] || exit 9
 echo done > closed; exit ` + code
		if err := a.startMinecraft(LaunchSpec{Command: "/bin/sh", Args: []string{"-c", script}}); err != nil {
			t.Fatal(err)
		}
		clean, err := a.stopMinecraftGracefully()
		if err != nil || clean != (code == "0") {
			t.Fatal(clean, err)
		}
		if _, err = os.Stat(filepath.Join(a.worldDir, "closed")); err != nil {
			t.Fatal(err)
		}
	}
}
func TestStaleFlushIgnored(t *testing.T) {
	now := time.Now()
	a := &Agent{saveConfirmed: make(chan struct{}, 1), flushAfter: now}
	a.processConsoleLine("server: Saving the game (this may take a moment!)", now.Add(-time.Second))
	a.processConsoleLine("server: Saved the game", now)
	if len(a.saveConfirmed) != 0 {
		t.Fatal("stale confirmation")
	}
}
func TestCommitMatching(t *testing.T) {
	r := commitResult{OK: true, Canonical: "r"}
	if !r.confirms("r", false) || r.confirms("other", false) || r.confirms("r", true) {
		t.Fatal("bad commit check")
	}
}

func TestCanceledWatchdogStillSavesCleanExit(t *testing.T) {
	var notified, committed atomic.Bool
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "stopping":
			notified.Store(true)
		case "prepare":
			fmt.Fprintf(w, `{"revisionId":"clean","uploadUrl":"http://%s/upload"}`, r.Host)
		case "upload":
			io.Copy(io.Discard, r.Body)
		case "commit":
			committed.Store(true)
			fmt.Fprint(w, `{"ok":true,"canonicalRevisionId":"clean"}`)
		default:
			t.Error("unexpected request")
		}
	})
	script := `read cmd; echo 'server: Saving the game (this may take a moment!)'; echo 'server: Saved the game'; read cmd; exit 0`
	if err := a.startMinecraft(LaunchSpec{Command: "/bin/sh", Args: []string{"-c", script}}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	reason := a.runWatchdogLoop(ctx, time.Second)
	if reason != "signal" {
		t.Fatal(reason)
	}
	if err := a.finish(reason, false, false); err != nil || !notified.Load() || !committed.Load() {
		t.Fatal("shutdown incomplete", err)
	}
}

func TestCanceledBeforeLaunchReportsFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var failed atomic.Bool
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "enroll":
			fmt.Fprintf(w, `{"agentToken":"local","serverJarUrl":"http://%s/jar"}`, r.Host)
		case "jar":
			cancel()
			http.Error(w, "aborted", 503)
		case "failed":
			var b map[string]any
			json.NewDecoder(r.Body).Decode(&b)
			failed.Store(b["jvmNeverStarted"] == true)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})
	a.serverJarPath = filepath.Join(a.cfg.WorkDir, "synthetic.jar")
	if err := a.Run(ctx); err != nil || !failed.Load() {
		t.Fatal("pre-launch failure not reported", err)
	}
}
func TestStoppingRetryAndVerifiedPutReplay(t *testing.T) {
	var stops, puts, commits atomic.Int32
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PUT" {
			puts.Add(1)
			io.Copy(io.Discard, r.Body)
			w.WriteHeader(201)
			return
		}
		var b map[string]any
		json.NewDecoder(r.Body).Decode(&b)
		if b["stopReason"] != "signal" {
			t.Error("missing signal")
		}
		switch filepath.Base(r.URL.Path) {
		case "stopping":
			if stops.Add(1) == 1 {
				http.Error(w, "lost", 503)
			}
		case "prepare":
			if stops.Load() < 2 {
				http.Error(w, "enrolled", 409)
				return
			}
			fmt.Fprintf(w, `{"revisionId":"r","recoveryOnly":true,"uploadUrl":"http://%s/upload"}`, r.Host)
		case "commit":
			if commits.Add(1) == 1 {
				http.Error(w, "snapshot_blob_verification_failed", 409)
				return
			}
			fmt.Fprint(w, `{"ok":true,"recoveryOnly":true,"recoveryRevisionId":"r"}`)
		default:
			t.Error("unexpected path")
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	a.stopping(ctx, "signal", false)
	if err := a.saveAndCommitSnapshot(ctx, "signal", false, true); err != nil || puts.Load() != 1 || commits.Load() != 2 || stops.Load() != 2 {
		t.Fatal("retry sequence failed", err)
	}
}
func TestExpiredGrantRequiresNewProtection(t *testing.T) {
	var prepares, puts atomic.Int32
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "prepare":
			fmt.Fprintf(w, `{"revisionId":"r%d","uploadUrl":"http://%s/upload","recoveryOnly":%t}`, prepares.Add(1), r.Host, prepares.Load() == 1)
		case "upload":
			puts.Add(1)
			http.Error(w, "expired", 403)
		case "commit":
			http.Error(w, "snapshot_blob_verification_failed", 409)
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	err := a.saveAndCommitSnapshot(ctx, "signal", false, true)
	if err == nil || ctx.Err() != nil || prepares.Load() != 2 || puts.Load() != 1 {
		t.Fatal("failed to recheck protection", err)
	}
}
func TestVanillaPaperFlushMessages(t *testing.T) {
	for _, prefix := range []string{"[12:34:56] [Server thread/INFO]: ", "[12:34:56 INFO]: "} {
		a := &Agent{saveConfirmed: make(chan struct{}, 1)}
		a.processConsoleLine(prefix+"Saving the game (this may take a moment!)", time.Now())
		a.processConsoleLine(prefix+"Saved the game", time.Now())
		if len(a.saveConfirmed) != 1 {
			t.Fatal(prefix)
		}
	}
}

func TestPublishDeadlineRetainsArchive(t *testing.T) {
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) { http.Error(w, "offline", 503) })
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	err := a.saveAndCommitSnapshot(ctx, "signal", false, true)
	files, _ := filepath.Glob(filepath.Join(a.cfg.WorkDir, "snapshot-*.tar.gz"))
	if err != context.DeadlineExceeded || len(files) != 1 {
		t.Fatal("deadline or retention failed", err)
	}
}

func TestRecoveryUpgrade(t *testing.T) {
	for _, early := range []bool{true, false} {
		a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
			switch filepath.Base(r.URL.Path) {
			case "prepare":
				fmt.Fprintf(w, `{"revisionId":"r","uploadUrl":"http://%s/upload","recoveryOnly":%t}`, r.Host, early)
			case "upload":
				io.Copy(io.Discard, r.Body)
			case "commit":
				var b map[string]any
				json.NewDecoder(r.Body).Decode(&b)
				if b["recoveryOnly"] != early {
					t.Error("prepare upgrade not propagated")
				}
				fmt.Fprint(w, `{"ok":true,"recoveryOnly":true,"recoveryRevisionId":"r"}`)
			default:
				t.Error("unexpected path")
			}
		})
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := a.saveAndCommitSnapshot(ctx, "signal", false, false)
		cancel()
		if err != nil {
			t.Fatal(err)
		}
	}
	if (commitResult{OK: true, RecoveryOnly: true, Recovery: "other"}).confirms("r", false) {
		t.Fatal("wrong recovery revision")
	}
}
func TestNoNeverStartedAfterWait(t *testing.T) {
	a := testAgent(t, func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		json.NewDecoder(r.Body).Decode(&b)
		if _, ok := b["jvmNeverStarted"]; ok {
			t.Error("unsafe release flag")
		}
	})
	a.mcExited = true
	if err := a.reportFailure(context.Background(), "exit"); err != nil {
		t.Fatal(err)
	}
}
