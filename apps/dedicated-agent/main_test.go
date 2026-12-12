package main

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

func TestPlayerTrackingIdleAutoStopAndCommandSanitization(t *testing.T) {
	now := time.Date(2026, 4, 15, 12, 0, 0, 0, time.UTC)
	agent := &Agent{
		onlinePlayers:       make(map[string]struct{}),
		idleAutoStopMinutes: 20,
		saveConfirmed:       make(chan struct{}, 2),
	}

	agent.processConsoleLine("[12:00:00] [Server thread/INFO]: Done (3.21s)! For help, type \"help\"", now)
	if !agent.mcReady {
		t.Fatalf("expected mcReady=true")
	}
	if agent.shouldIdleAutoStop(now) {
		t.Fatalf("should not idle-stop immediately")
	}
	if !agent.shouldIdleAutoStop(now.Add(20 * time.Minute)) {
		t.Fatalf("expected idle auto-stop after 20 minutes with 0 players")
	}

	// Player joins -> resets idle timer
	agent.processConsoleLine("[12:05:00] [Server thread/INFO]: Steve joined the game", now.Add(5*time.Minute))
	if len(agent.onlinePlayers) != 1 {
		t.Fatalf("expected 1 player, got %d", len(agent.onlinePlayers))
	}
	if agent.shouldIdleAutoStop(now.Add(40 * time.Minute)) {
		t.Fatalf("should not idle-stop while player is online")
	}

	// Player leaves -> idle timer restarts from leave time
	leaveAt := now.Add(10 * time.Minute)
	agent.processConsoleLine("[12:10:00] [Server thread/INFO]: Steve left the game", leaveAt)
	if len(agent.onlinePlayers) != 0 {
		t.Fatalf("expected 0 players, got %d", len(agent.onlinePlayers))
	}
	if agent.shouldIdleAutoStop(leaveAt.Add(19 * time.Minute)) {
		t.Fatalf("should not idle-stop before 20m after last player left")
	}
	if !agent.shouldIdleAutoStop(leaveAt.Add(20 * time.Minute)) {
		t.Fatalf("expected idle auto-stop 20m after last player left")
	}

	// Command sanitization strips CR/LF/control chars
	got := sanitizeCommandForConsole("say hello\r\nstop\x07")
	if got != "say hellostop" {
		t.Fatalf("unexpected sanitized command: %q", got)
	}
}

func TestPrepareMinecraftFilesMergesExistingServerProperties(t *testing.T) {
	workDir := t.TempDir()
	gameDir := filepath.Join(workDir, "game")
	if err := os.MkdirAll(gameDir, 0o755); err != nil {
		t.Fatal(err)
	}
	existing := "# existing\nlevel-seed=12345\nmotd=Old MOTD\npvp=true\nwhite-list=false\n"
	if err := os.WriteFile(filepath.Join(gameDir, "server.properties"), []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	pvpFalse := false
	wlTrue := true
	agent := &Agent{
		cfg:      Config{WorkDir: workDir, ServerPort: 25565},
		worldDir: gameDir,
	}
	err := agent.prepareMinecraftFiles(nil, &ServerSettings{
		Motd:             "Updated MOTD",
		Difficulty:       "hard",
		Gamemode:         "survival",
		Pvp:              &pvpFalse,
		WhitelistEnabled: &wlTrue,
	})
	if err != nil {
		t.Fatalf("prepareMinecraftFiles failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(gameDir, "server.properties"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{
		"level-seed=12345",
		"motd=Updated MOTD",
		"difficulty=hard",
		"gamemode=survival",
		"pvp=false",
		"white-list=true",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("expected %q in merged server.properties:\n%s", want, text)
		}
	}
}

func TestSetupRuntimePaperAndQuilt(t *testing.T) {
	jarBytes := []byte("mock-server-jar")
	h := sha256.Sum256(jarBytes)
	jarSHA := hex.EncodeToString(h[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(jarBytes)
	}))
	defer srv.Close()

	workDir := t.TempDir()
	agent := &Agent{
		cfg:        Config{WorkDir: workDir, JavaPath: "java", Xmx: "12G"},
		httpClient: srv.Client(),
		worldDir:   filepath.Join(workDir, "game"),
	}
	_ = os.MkdirAll(agent.worldDir, 0o755)

	paperSpec, err := agent.setupRuntime(context.Background(), &EnrollResponse{
		Modpack: &ModpackSpec{
			MinecraftVersion: "1.21.1",
			Loader:           LoaderSpec{Kind: "paper", Version: "130", JarURL: srv.URL + "/paper.jar", JarSHA256: jarSHA},
		},
	})
	if err != nil || !strings.Contains(strings.Join(paperSpec.Args, " "), "paper-server.jar") {
		t.Fatalf("unexpected paper launch spec: %+v err=%v", paperSpec, err)
	}
	if !strings.Contains(strings.Join(paperSpec.Args, " "), "-Djava.io.tmpdir="+filepath.Join(workDir, "tmp")) ||
		!strings.Contains(strings.Join(paperSpec.Args, " "), "-Dorg.sqlite.tmpdir="+filepath.Join(workDir, "tmp")) {
		t.Fatalf("expected writable tmpdir JVM flags, got: %+v", paperSpec.Args)
	}

	quiltSpec, err := agent.setupRuntime(context.Background(), &EnrollResponse{
		Modpack: &ModpackSpec{
			MinecraftVersion: "1.20.1",
			Loader:           LoaderSpec{Kind: "quilt", Version: "0.26.4", JarURL: srv.URL + "/quilt.jar", JarSHA256: jarSHA},
		},
	})
	if err != nil || !strings.Contains(strings.Join(quiltSpec.Args, " "), "quilt-server-launch.jar") {
		t.Fatalf("unexpected quilt launch spec: %+v err=%v", quiltSpec, err)
	}
}

func TestLoadAgentConfigEnvJSON(t *testing.T) {
	t.Setenv("XMCL_AGENT_CONFIG_JSON", `{"controlPlaneUrl":"https://api.example.com","allocationId":"alloc-json","instanceId":"inst-1","enrollmentToken":"tok-1","workDir":"/custom/work","javaPath":"/opt/java/bin/java","xmx":"4G","serverPort":25570}`)
	t.Setenv("XMCL_AGENT_CONFIG_B64", base64.StdEncoding.EncodeToString([]byte(`{"allocationId":"alloc-b64"}`)))

	cfg, err := loadAgentConfig("/nonexistent/agent.json")
	if err != nil {
		t.Fatalf("loadAgentConfig failed: %v", err)
	}
	if cfg.AllocationID != "alloc-json" || cfg.ControlPlaneURL != "https://api.example.com" || cfg.InstanceID != "inst-1" || cfg.EnrollmentToken != "tok-1" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
	if cfg.WorkDir != "/custom/work" || cfg.JavaPath != "/opt/java/bin/java" || cfg.Xmx != "4G" || cfg.ServerPort != 25570 {
		t.Fatalf("unexpected explicit values: %+v", cfg)
	}
}

func TestLoadAgentConfigEnvB64AndDefaults(t *testing.T) {
	t.Setenv("XMCL_AGENT_CONFIG_JSON", "")
	payload := `{"controlPlaneUrl":"https://api.example.com","allocationId":"alloc-b64","instanceId":"inst-2","enrollmentToken":"tok-2"}`
	t.Setenv("XMCL_AGENT_CONFIG_B64", base64.StdEncoding.EncodeToString([]byte(payload)))

	cfg, err := loadAgentConfig("/nonexistent/agent.json")
	if err != nil {
		t.Fatalf("loadAgentConfig failed: %v", err)
	}
	if cfg.AllocationID != "alloc-b64" || cfg.ControlPlaneURL != "https://api.example.com" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
	if cfg.WorkDir != "/var/lib/xmcl-dedicated" {
		t.Fatalf("expected default WorkDir, got %q", cfg.WorkDir)
	}
	if cfg.JavaPath != "java" {
		t.Fatalf("expected default JavaPath, got %q", cfg.JavaPath)
	}
	if cfg.Xmx != "2G" {
		t.Fatalf("expected default Xmx, got %q", cfg.Xmx)
	}
	if cfg.ServerPort != 25565 {
		t.Fatalf("expected default ServerPort, got %d", cfg.ServerPort)
	}
}

func TestLoadAgentConfigFileFallbackAndDefaults(t *testing.T) {
	t.Setenv("XMCL_AGENT_CONFIG_JSON", "")
	t.Setenv("XMCL_AGENT_CONFIG_B64", "")

	cfgFile := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(cfgFile, []byte(`{"controlPlaneUrl":"https://cp.example.com","allocationId":"alloc-file","instanceId":"inst-3","enrollmentToken":"tok-3"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := loadAgentConfig(cfgFile)
	if err != nil {
		t.Fatalf("loadAgentConfig failed: %v", err)
	}
	if cfg.AllocationID != "alloc-file" || cfg.ControlPlaneURL != "https://cp.example.com" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
	if cfg.WorkDir != "/var/lib/xmcl-dedicated" || cfg.JavaPath != "java" || cfg.Xmx != "2G" || cfg.ServerPort != 25565 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
}

func TestSnapshotExcludesFabricCacheAndRuntime(t *testing.T) {
	gameDir := t.TempDir()
	mustWrite := func(rel, content string) {
		p := filepath.Join(gameDir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("world/level.dat", "world")
	mustWrite(".fabric/remappedJars/minecraft-1.20.1-0.16.10/server-intermediary.jar", "remapped-mc")
	mustWrite(".fabric/processedMods/example.jar", "processed-mod")
	mustWrite(".fabric/server/server.jar", "raw-server-jar")
	mustWrite("mods/fabric-api.jar", "mod-bytes")
	mustWrite("libraries/net/fabricmc/loader.jar", "lib-bytes")
	mustWrite("fabric-server-launch.jar", "launcher-bytes")

	snapPath := filepath.Join(t.TempDir(), "snap.tar.gz")
	if _, _, err := createTarGz(gameDir, snapPath, true); err != nil {
		t.Fatalf("createTarGz failed: %v", err)
	}
	restoreDir := t.TempDir()
	if err := extractTarGz(snapPath, restoreDir); err != nil {
		t.Fatalf("extractTarGz failed: %v", err)
	}

	if _, err := os.Stat(filepath.Join(restoreDir, "world/level.dat")); err != nil {
		t.Fatalf("expected world/level.dat in snapshot, err=%v", err)
	}
	for _, mustSkip := range []string{
		".fabric/remappedJars/minecraft-1.20.1-0.16.10/server-intermediary.jar",
		".fabric/processedMods/example.jar",
		".fabric/server/server.jar",
		"mods/fabric-api.jar",
		"libraries/net/fabricmc/loader.jar",
		"fabric-server-launch.jar",
	} {
		if _, err := os.Stat(filepath.Join(restoreDir, mustSkip)); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be excluded from snapshot", mustSkip)
		}
	}
}



func TestCollectDiagnosticsAndBounds(t *testing.T) {
	worldDir := t.TempDir()
	crashDir := filepath.Join(worldDir, "crash-reports")
	logsDir := filepath.Join(worldDir, "logs")
	modsDir := filepath.Join(worldDir, "mods")
	if err := os.MkdirAll(crashDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(logsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Create 7 crash reports with distinct mtimes; expect top 5 newest-first and truncation > 24 KiB.
	baseTime := time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC)
	for i := 0; i < 7; i++ {
		name := fmt.Sprintf("crash-%02d.txt", i)
		p := filepath.Join(crashDir, name)
		content := fmt.Sprintf("report %d\n", i)
		if i == 6 {
			content = strings.Repeat("A", maxCrashReportBytes+512)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		mt := baseTime.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(p, mt, mt); err != nil {
			t.Fatal(err)
		}
	}
	// Non-.txt file should be ignored
	if err := os.WriteFile(filepath.Join(crashDir, "ignore.log"), []byte("nope"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Create two hs_err_pid logs; expect newest and bounded to <= 16 KiB.
	oldHs := filepath.Join(worldDir, "hs_err_pid100.log")
	newHs := filepath.Join(worldDir, "hs_err_pid200.log")
	if err := os.WriteFile(oldHs, []byte("old hs_err"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newHs, []byte(strings.Repeat("H", maxHsErrLogBytes+100)), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(oldHs, baseTime, baseTime)
	_ = os.Chtimes(newHs, baseTime.Add(5*time.Minute), baseTime.Add(5*time.Minute))

	// Create latest.log with 250 lines including OutOfMemoryError, and debug.log.
	var latestBuf strings.Builder
	for i := 1; i <= 250; i++ {
		if i == 240 {
			latestBuf.WriteString("Exception in thread main java.lang.OutOfMemoryError: Java heap space\n")
		} else {
			latestBuf.WriteString(fmt.Sprintf("latest line %03d\n", i))
		}
	}
	if err := os.WriteFile(filepath.Join(logsDir, "latest.log"), []byte(latestBuf.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(logsDir, "debug.log"), []byte("dbg-1\ndbg-2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Create mods/ jars and a non-jar file.
	for _, n := range []string{"zeta.jar", "alpha.jar", "README.txt"} {
		if err := os.WriteFile(filepath.Join(modsDir, n), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	code := 1
	diag := collectDiagnostics(worldDir, []string{"fallback line"}, &code, "", false)
	if diag == nil {
		t.Fatal("expected non-nil diagnostics")
	}
	if diag.CapturedAt == "" {
		t.Fatal("expected capturedAt")
	}
	if diag.ExitCode == nil || *diag.ExitCode != 1 {
		t.Fatalf("unexpected exitCode: %v", diag.ExitCode)
	}
	if !diag.OOMKilled {
		t.Fatal("expected OOMKilled=true from OutOfMemoryError in latest.log")
	}
	if len(diag.CrashReports) != 5 {
		t.Fatalf("expected 5 crash reports, got %d", len(diag.CrashReports))
	}
	if diag.CrashReports[0].Name != "crash-06.txt" || !diag.CrashReports[0].Truncated || len(diag.CrashReports[0].Content) != maxCrashReportBytes {
		t.Fatalf("unexpected newest crash report: %+v", diag.CrashReports[0])
	}
	if diag.CrashReports[4].Name != "crash-02.txt" {
		t.Fatalf("expected crash-02.txt as 5th report, got %s", diag.CrashReports[4].Name)
	}
	if diag.HsErrLog == nil || diag.HsErrLog.Name != "hs_err_pid200.log" || !diag.HsErrLog.Truncated || len(diag.HsErrLog.Content) != maxHsErrLogBytes {
		t.Fatalf("unexpected hsErrLog: %+v", diag.HsErrLog)
	}
	if len(diag.LatestLogTail) != maxDiagnosticLogLines || diag.LatestLogTail[0] != "latest line 051" || diag.LatestLogTail[len(diag.LatestLogTail)-1] != "latest line 250" {
		t.Fatalf("unexpected latestLogTail len=%d first=%q last=%q", len(diag.LatestLogTail), diag.LatestLogTail[0], diag.LatestLogTail[len(diag.LatestLogTail)-1])
	}
	if len(diag.DebugLogTail) != 2 || diag.DebugLogTail[0] != "dbg-1" {
		t.Fatalf("unexpected debugLogTail: %+v", diag.DebugLogTail)
	}
	if len(diag.Mods) != 2 || diag.Mods[0] != "alpha.jar" || diag.Mods[1] != "zeta.jar" {
		t.Fatalf("unexpected mods: %+v", diag.Mods)
	}

	// Fallback to consoleLines and exitCode 137 -> OOMKilled
	emptyDir := t.TempDir()
	code137 := 137
	diagFallback := collectDiagnostics(emptyDir, []string{"line-a", "line-b"}, &code137, "killed", false)
	if !diagFallback.OOMKilled {
		t.Fatal("expected OOMKilled=true for exitCode 137")
	}
	if len(diagFallback.LatestLogTail) != 2 || diagFallback.LatestLogTail[0] != "line-a" {
		t.Fatalf("expected fallback to consoleLines, got %+v", diagFallback.LatestLogTail)
	}
}

func TestReportFailureAndDiagnosticsHTTP(t *testing.T) {
	worldDir := t.TempDir()
	crashDir := filepath.Join(worldDir, "crash-reports")
	if err := os.MkdirAll(crashDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(crashDir, "crash-test.txt"), []byte("boom"), 0o644); err != nil {
		t.Fatal(err)
	}

	var failedBody map[string]any
	var diagBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-123" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/internal/dedicated-v1/failed":
			failedBody = payload
		case "/internal/dedicated-v1/diagnostics":
			diagBody = payload
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	code := 137
	agent := &Agent{
		cfg: Config{
			ControlPlaneURL: srv.URL,
			AllocationID:    "alloc-diag-1",
		},
		httpClient:   srv.Client(),
		agentToken:   "tok-123",
		worldDir:     worldDir,
		consoleLines: []string{"starting", "killed"},
		mcExitCode:   &code,
		mcExitSignal: "killed",
		mcOOMKilled:  true,
		mcExitErr:    "signal: killed",
	}

	if err := agent.reportFailure(context.Background(), "minecraft exited before ready"); err != nil {
		t.Fatalf("reportFailure failed: %v", err)
	}
	if failedBody == nil {
		t.Fatal("expected /internal/dedicated-v1/failed request")
	}
	failedDiag, ok := failedBody["diagnostics"].(map[string]any)
	if !ok || failedDiag["oomKilled"] != true {
		t.Fatalf("expected diagnostics with oomKilled=true in failedBody: %+v", failedBody)
	}

	if err := agent.reportDiagnostics(context.Background(), "process_exited"); err != nil {
		t.Fatalf("reportDiagnostics failed: %v", err)
	}
	if diagBody == nil || diagBody["reason"] != "process_exited" || diagBody["error"] != "signal: killed" {
		t.Fatalf("unexpected diagBody: %+v", diagBody)
	}
	diagPayload, ok := diagBody["diagnostics"].(map[string]any)
	if !ok {
		t.Fatalf("expected diagnostics object in diagBody: %+v", diagBody)
	}
	reports, ok := diagPayload["crashReports"].([]any)
	if !ok || len(reports) != 1 {
		t.Fatalf("expected 1 crash report in diagPayload: %+v", diagPayload)
	}
}
