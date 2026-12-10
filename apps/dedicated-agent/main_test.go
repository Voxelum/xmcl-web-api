package main

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestExtractLeanBundleAndConcurrentRemoteModDownloads(t *testing.T) {
	// Serve two mock mods (one verified by SHA-512 like Modrinth, one by SHA-256)
	mod1Bytes := []byte("mock-fabric-api-jar-bytes")
	h512 := sha512.Sum512(mod1Bytes)
	mod1SHA512 := hex.EncodeToString(h512[:])

	mod2Bytes := []byte("mock-lithium-jar-bytes")
	h256 := sha256.Sum256(mod2Bytes)
	mod2SHA256 := hex.EncodeToString(h256[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mod1.jar":
			_, _ = w.Write(mod1Bytes)
		case "/mod2.jar":
			_, _ = w.Write(mod2Bytes)
		case "/bundle.zip":
			zw := zip.NewWriter(w)
			f1, _ := zw.Create("instance/config/lithium.properties")
			_, _ = f1.Write([]byte("mixin.world=true\n"))
			f2, _ := zw.Create("instance/mods/custom-local.jar")
			_, _ = f2.Write([]byte("custom-fallback-mod"))
			f3, _ := zw.Create("bundle.json")
			_, _ = f3.Write([]byte(`{"schemaVersion":1}`))
			_ = zw.Close()
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	workDir := t.TempDir()
	agent := &Agent{
		cfg:        Config{WorkDir: workDir, ServerPort: 25565},
		httpClient: srv.Client(),
		worldDir:   filepath.Join(workDir, "game"),
	}
	if err := os.MkdirAll(agent.worldDir, 0o755); err != nil {
		t.Fatal(err)
	}

	err := agent.applyModpack(context.Background(), &ModpackSpec{
		MinecraftVersion: "1.20.1",
		Loader:           LoaderSpec{Kind: "fabric", Version: "0.16.10"},
		BundleURL:        srv.URL + "/bundle.zip",
		RemoteMods: []ModDownload{
			{Path: "mods/fabric-api.jar", URL: srv.URL + "/mod1.jar", SHA512: mod1SHA512, SizeBytes: int64(len(mod1Bytes))},
			{Path: "mods/lithium.jar", URL: srv.URL + "/mod2.jar", SHA256: mod2SHA256, SizeBytes: int64(len(mod2Bytes))},
		},
	})
	if err != nil {
		t.Fatalf("applyModpack failed: %v", err)
	}

	// Verify config, local fallback mod, and remote mods all exist; metadata bundle.json not extracted
	if got, err := os.ReadFile(filepath.Join(agent.worldDir, "config/lithium.properties")); err != nil || string(got) != "mixin.world=true\n" {
		t.Fatalf("unexpected config: %q err=%v", string(got), err)
	}
	if got, err := os.ReadFile(filepath.Join(agent.worldDir, "mods/custom-local.jar")); err != nil || string(got) != "custom-fallback-mod" {
		t.Fatalf("unexpected local mod: %q err=%v", string(got), err)
	}
	if got, err := os.ReadFile(filepath.Join(agent.worldDir, "mods/fabric-api.jar")); err != nil || string(got) != string(mod1Bytes) {
		t.Fatalf("unexpected mod1: %q err=%v", string(got), err)
	}
	if _, err := os.Stat(filepath.Join(agent.worldDir, "bundle.json")); !os.IsNotExist(err) {
		t.Fatalf("bundle.json should not be extracted into game dir")
	}

	// Verify snapshot separation excludes re-downloadable mods/libraries when excludeRuntime=true
	if err := os.MkdirAll(filepath.Join(agent.worldDir, "world"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agent.worldDir, "world/level.dat"), []byte("world-data"), 0o644); err != nil {
		t.Fatal(err)
	}
	snapPath := filepath.Join(workDir, "snap.tar.gz")
	if _, _, err := createTarGz(agent.worldDir, snapPath, true); err != nil {
		t.Fatalf("createTarGz failed: %v", err)
	}
	restoreDir := filepath.Join(workDir, "restored")
	if err := extractTarGz(snapPath, restoreDir); err != nil {
		t.Fatalf("extractTarGz failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(restoreDir, "world/level.dat")); err != nil {
		t.Fatalf("world/level.dat missing from snapshot: %v", err)
	}
	if _, err := os.Stat(filepath.Join(restoreDir, "mods/fabric-api.jar")); !os.IsNotExist(err) {
		t.Fatalf("mods/ should be excluded from snapshot when modpack spec is active")
	}
}

func TestRemoteModHashMismatchRejected(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("tampered-jar"))
	}))
	defer srv.Close()

	workDir := t.TempDir()
	agent := &Agent{
		cfg:        Config{WorkDir: workDir},
		httpClient: srv.Client(),
		worldDir:   filepath.Join(workDir, "game"),
	}
	_ = os.MkdirAll(agent.worldDir, 0o755)
	err := agent.applyModpack(context.Background(), &ModpackSpec{
		RemoteMods: []ModDownload{
			{Path: "mods/bad.jar", URL: srv.URL + "/bad.jar", SHA256: "0000000000000000000000000000000000000000000000000000000000000000"},
		},
	})
	if err == nil {
		t.Fatalf("expected sha256 mismatch error")
	}
}

func TestOfflineLeaseWatchdogStopsWithoutControlPlane(t *testing.T) {
	agent := &Agent{
		cfg:            Config{ControlPlaneURL: "http://127.0.0.1:1"},
		httpClient:     &http.Client{Timeout: 50 * time.Millisecond},
		leaseExpiresAt: time.Now().Add(150 * time.Millisecond).UnixMilli(),
	}
	reason := agent.runWatchdogLoop(context.Background(), 50*time.Millisecond)
	if reason != "lease_expired" {
		t.Fatalf("expected lease_expired, got %s", reason)
	}
}
