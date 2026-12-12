package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestJvmBaseArgsIncludesG1GCFlags(t *testing.T) {
	a := &Agent{
		cfg: Config{
			WorkDir: t.TempDir(),
			Xmx:     "4G",
		},
	}
	args := a.jvmBaseArgs()
	joined := strings.Join(args, " ")
	required := []string{
		"-Xms512M",
		"-Xmx4G",
		"-XX:+UseG1GC",
		"-XX:+ParallelRefProcEnabled",
		"-XX:MaxGCPauseMillis=200",
		"-XX:+UnlockExperimentalVMOptions",
		"-XX:+DisableExplicitGC",
		"-XX:G1NewSizePercent=30",
		"-XX:G1MaxNewSizePercent=40",
		"-XX:G1HeapRegionSize=8M",
		"-XX:G1ReservePercent=20",
		"-XX:InitiatingHeapOccupancyPercent=15",
	}
	for _, flag := range required {
		if !strings.Contains(joined, flag) {
			t.Fatalf("expected jvmBaseArgs to include %q, got %v", flag, args)
		}
	}
}

func TestWatchdogMaxUptimeCeiling(t *testing.T) {
	a := &Agent{
		cfg: Config{
			ControlPlaneURL:  "http://127.0.0.1:1", // unreachable control plane
			MaxUptimeSeconds: 1,
		},
		httpClient:     &http.Client{Timeout: 50 * time.Millisecond},
		leaseExpiresAt: time.Now().Add(24 * time.Hour).UnixMilli(),
	}
	if got := a.maxUptime(); got != time.Second {
		t.Fatalf("expected maxUptime=1s, got %s", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reason := a.runWatchdogLoop(ctx, 200*time.Millisecond)
	if reason != "max_uptime_reached" {
		t.Fatalf("expected watchdog to return max_uptime_reached, got %q", reason)
	}
}
