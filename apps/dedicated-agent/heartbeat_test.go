package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type pulseTransport func(*http.Request) (*http.Response, error)

func (f pulseTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func checkBudget(t *testing.T, r *http.Request) {
	d, ok := r.Context().Deadline()
	if !ok || time.Until(d) < 10*time.Second || time.Until(d) > 21*time.Second {
		t.Error("wrong deadline", d)
	}
}
func TestBlockedHeartbeatLocalStops(t *testing.T) {
	for _, reason := range []string{"lease_expired", "idle_auto_stop", "process_exited", "signal", "max_uptime_reached"} {
		t.Run(reason, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			started := make(chan struct{}, 2)
			done := make(chan struct{}, 2)
			a := &Agent{cfg: Config{MaxUptimeSeconds: 1}, exited: make(chan struct{}), leaseExpiresAt: time.Now().Add(time.Hour).UnixMilli(), httpClient: &http.Client{Transport: pulseTransport(func(r *http.Request) (*http.Response, error) {
				checkBudget(t, r)
				started <- struct{}{}
				<-r.Context().Done()
				done <- struct{}{}
				return nil, r.Context().Err()
			})}}
			result := make(chan string, 1)
			go func() { result <- a.runWatchdogLoop(ctx, 10*time.Millisecond) }()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("no request")
			}
			switch reason {
			case "lease_expired":
				a.setLeaseExpiresAt(1)
			case "idle_auto_stop":
				a.mu.Lock()
				a.mcReady = true
				a.idleAutoStopMinutes = 20
				a.idleSince = time.Now().Add(-20 * time.Minute)
				a.mu.Unlock()
			case "signal":
				cancel()
			case "process_exited":
				close(a.exited)
			}
			select {
			case got := <-result:
				if got != reason {
					t.Fatal(got)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("blocked")
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("not canceled")
			}
			if len(started) != 0 {
				t.Fatal("overlap")
			}
		})
	}
}

type pulseWriter struct{ bytes.Buffer }

func (*pulseWriter) Close() error { return nil }
func TestLostCommandAck(t *testing.T) {
	w := new(pulseWriter)
	a := &Agent{stdin: w, unsentConsoleLines: []string{"old"}}
	var recent []string
	p := PendingCommand{CommandID: "id", Command: "say hi"}
	attempt := 0
	ctx := context.Background()
	a.httpClient = &http.Client{Transport: pulseTransport(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "stopping") {
			checkBudget(t, r)
		} else {
			var body struct{ AckedCommandIds, ConsoleLines []string }
			if json.NewDecoder(r.Body).Decode(&body) != nil || strings.Join(body.AckedCommandIds, ",") != "id" {
				t.Fatal("bad ack", body, r.URL.Path)
			}
			attempt++
			if attempt == 1 {
				a.processConsoleLine("new", time.Now())
				return nil, errors.New("lost")
			}
			if strings.Join(body.ConsoleLines, ",") != "old,new" {
				t.Fatal(body.ConsoleLines)
			}
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"desiredState":"running"}`))}, nil
	})}
	for i := 0; i < 2; i++ {
		if !a.executePending(ctx, []PendingCommand{p, p}, &recent) {
			t.Fatal("command")
		}
		if _, err := a.heartbeat(ctx); (err != nil) != (i == 0) {
			t.Fatal(err)
		}
	}
	if w.String() != "say hi\n" || len(a.ackedCommandIDs) != 0 {
		t.Fatal(w.String())
	}
	a.stopping(ctx, "signal", false)
}
func TestHeartbeatBackoff(t *testing.T) {
	for i, maxSec := range []int{2, 4, 8, 16, 30, 30, 30} {
		d := heartbeatDelay(2*time.Second, i)
		limit := time.Duration(maxSec) * time.Second
		if d < limit/2 || d > limit || i == 0 && d != limit {
			t.Fatal(i, d)
		}
	}
}

func TestSlowHeartbeatRecovery(t *testing.T) {
	t.Parallel()
	const interval = 100 * time.Millisecond
	var active, attempt atomic.Int32
	var completed time.Time
	a := &Agent{leaseExpiresAt: time.Now().Add(time.Minute).UnixMilli()}
	a.httpClient = &http.Client{Transport: pulseTransport(func(r *http.Request) (*http.Response, error) {
		if active.Add(1) != 1 {
			active.Add(-1)
			t.Error("overlapping heartbeats")
			return nil, errors.New("overlap")
		}
		defer active.Add(-1)
		n := attempt.Add(1)
		if n > 1 && n <= 5 {
			gap := time.Since(completed)
			lower := []time.Duration{0, 0, interval, 2 * interval, 4 * interval, interval}[n]
			if gap < lower || gap > 2*lower+100*time.Millisecond {
				t.Errorf("attempt %d: gap %s outside retry bounds", n, gap)
			}
		}
		defer func() { completed = time.Now() }()
		if n <= 3 {
			return nil, errors.New("offline")
		}
		body := `{"desiredState":"stop"}`
		if n == 4 {
			select {
			case <-time.After(5500 * time.Millisecond):
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
			body = `{"desiredState":"running","idleAutoStopMinutes":17}`
		} else if a.getIdleAutoStopMinutes() != 17 {
			t.Error("slow response not applied")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	if reason := a.runWatchdogLoop(ctx, interval); reason != "requested_stop" || attempt.Load() != 5 {
		t.Fatal(reason, attempt.Load())
	}
}

func TestSlowStoppingConfirmed(t *testing.T) {
	t.Parallel()
	confirmed := false
	a := &Agent{httpClient: &http.Client{Transport: pulseTransport(func(r *http.Request) (*http.Response, error) {
		select {
		case <-time.After(3500 * time.Millisecond):
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		confirmed = true
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}}
	a.stopping(context.Background(), "idle_auto_stop", false)
	if !confirmed {
		t.Fatal("stopping canceled before confirmation")
	}
}
