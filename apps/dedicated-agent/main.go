package main

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Config struct {
	ControlPlaneURL string `json:"controlPlaneUrl"`
	AllocationID    string `json:"allocationId"`
	InstanceID      string `json:"instanceId"`
	EnrollmentToken string `json:"enrollmentToken"`
	WorkDir         string `json:"workDir"`
	JavaPath        string `json:"javaPath"`
	Xmx             string `json:"xmx"`
	ServerPort      int    `json:"serverPort"`
}

type LoaderSpec struct {
	Kind       string `json:"kind"` // "vanilla" | "fabric" | "forge" | "neoforge"
	Version    string `json:"version,omitempty"`
	JarURL     string `json:"jarUrl,omitempty"`
	JarSHA256  string `json:"jarSha256,omitempty"`
	JarSHA1    string `json:"jarSha1,omitempty"`
	MainJar    string `json:"mainJar,omitempty"`
}

type ModDownload struct {
	Path      string `json:"path"` // relative under game dir, e.g. "mods/fabric-api.jar"
	URL       string `json:"url"`
	SHA256    string `json:"sha256,omitempty"`
	SHA512    string `json:"sha512,omitempty"`
	SHA1      string `json:"sha1,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
}

type ModpackSpec struct {
	MinecraftVersion string        `json:"minecraftVersion"`
	Loader           LoaderSpec    `json:"loader"`
	BundleURL        string        `json:"bundleUrl,omitempty"`
	BundleSHA256     string        `json:"bundleSha256,omitempty"`
	RemoteMods       []ModDownload `json:"remoteMods,omitempty"`
	OnlineMode       *bool         `json:"onlineMode,omitempty"`
	Motd             string        `json:"motd,omitempty"`
	MaxPlayers       int           `json:"maxPlayers,omitempty"`
	ViewDistance     int           `json:"viewDistance,omitempty"`
}

type EnrollResponse struct {
	AgentToken      string       `json:"agentToken"`
	ServerJarURL    string       `json:"serverJarUrl"`
	ServerJarSHA256 string       `json:"serverJarSha256"`
	RestoreURL      string       `json:"restoreUrl,omitempty"`
	RestoreSHA256   string       `json:"restoreSha256,omitempty"`
	Modpack         *ModpackSpec `json:"modpack,omitempty"`
	LeaseExpiresAt  int64        `json:"leaseExpiresAt"`
	ContinuityNote  string       `json:"continuityNote,omitempty"`
}

type HeartbeatResponse struct {
	DesiredState   string `json:"desiredState"` // "running" | "stop"
	LeaseExpiresAt int64  `json:"leaseExpiresAt"`
}

type SaveUploadGrant struct {
	RevisionID string            `json:"revisionId"`
	UploadURL  string            `json:"uploadUrl"`
	Headers    map[string]string `json:"headers,omitempty"`
}

type Agent struct {
	cfg        Config
	httpClient *http.Client
	agentToken string

	mu             sync.Mutex
	cmd            *exec.Cmd
	stdin          io.WriteCloser
	mcReady        bool
	mcExited       bool
	mcExitErr      string
	leaseExpiresAt int64
	saveConfirmed  chan struct{}
	consoleLines   []string
	serverJarPath  string
	worldDir       string
}

func main() {
	cfgPath := flag.String("config", "/etc/xmcl-dedicated/agent.json", "agent config path")
	flag.Parse()

	raw, err := os.ReadFile(*cfgPath)
	if err != nil {
		log.Fatalf("read config: %v", err)
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		log.Fatalf("parse config: %v", err)
	}
	if cfg.WorkDir == "" {
		cfg.WorkDir = "/var/lib/xmcl-dedicated"
	}
	if cfg.JavaPath == "" {
		cfg.JavaPath = "java"
	}
	if cfg.Xmx == "" {
		cfg.Xmx = "2G"
	}
	if cfg.ServerPort == 0 {
		cfg.ServerPort = 25565
	}

	agent := &Agent{
		cfg:           cfg,
		httpClient:    &http.Client{Timeout: 120 * time.Second},
		saveConfirmed: make(chan struct{}, 8),
		serverJarPath: filepath.Join(cfg.WorkDir, "server.jar"),
		worldDir:      filepath.Join(cfg.WorkDir, "game"),
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := agent.Run(ctx); err != nil {
		log.Fatalf("agent failed: %v", err)
	}
	log.Printf("agent exited cleanly")
}

func (a *Agent) Run(ctx context.Context) error {
	if err := os.MkdirAll(a.worldDir, 0o755); err != nil {
		return err
	}

	// 1. Outbound one-time enrollment
	log.Printf("[agent] enrolling allocation=%s instance=%s -> %s", a.cfg.AllocationID, a.cfg.InstanceID, a.cfg.ControlPlaneURL)
	enrollResp, err := a.enroll(ctx)
	if err != nil {
		return fmt.Errorf("enroll: %w", err)
	}
	a.agentToken = enrollResp.AgentToken
	a.leaseExpiresAt = enrollResp.LeaseExpiresAt
	log.Printf("[agent] enrolled successfully, leaseExpiresAt=%d", a.leaseExpiresAt)

	// 2-4. Download runtime + lean modpack bundle/remote mods + canonical world snapshot concurrently
	// (extraction happens in deterministic order after downloads complete: runtime -> bundle -> restore).
	var (
		launchCmd    LaunchSpec
		runtimeErr   error
		modpackErr   error
		restoreErr   error
		restorePath  string
		prepWG       sync.WaitGroup
		prepCtx, cancelPrep = context.WithCancel(ctx)
	)
	defer cancelPrep()

	prepWG.Add(1)
	go func() {
		defer prepWG.Done()
		launchCmd, runtimeErr = a.setupRuntime(prepCtx, enrollResp)
		if runtimeErr != nil {
			cancelPrep()
		}
	}()

	if enrollResp.Modpack != nil {
		prepWG.Add(1)
		go func() {
			defer prepWG.Done()
			modpackErr = a.applyModpack(prepCtx, enrollResp.Modpack)
			if modpackErr != nil {
				cancelPrep()
			}
		}()
	}

	if enrollResp.RestoreURL != "" {
		restorePath = filepath.Join(a.cfg.WorkDir, "restore.tar.gz")
		prepWG.Add(1)
		go func() {
			defer prepWG.Done()
			restoreErr = a.downloadVerified(prepCtx, enrollResp.RestoreURL, restorePath, HashExpect{SHA256: enrollResp.RestoreSHA256})
			if restoreErr != nil {
				cancelPrep()
			}
		}()
	}

	prepWG.Wait()
	if runtimeErr != nil {
		return fmt.Errorf("setup runtime: %w", runtimeErr)
	}
	if modpackErr != nil {
		return fmt.Errorf("apply modpack: %w", modpackErr)
	}
	if restoreErr != nil {
		return fmt.Errorf("download restore archive: %w", restoreErr)
	}

	// Extract canonical world snapshot after runtime & modpack files are in place
	// so persisted world/ and server state overlay cleanly.
	if restorePath != "" {
		if err := extractTarGz(restorePath, a.worldDir); err != nil {
			return fmt.Errorf("extract restore archive: %w", err)
		}
		_ = os.Remove(restorePath)
		log.Printf("[agent] restored canonical world snapshot into %s", a.worldDir)
	}

	// 5. Write eula.txt and default server.properties (only if absent)
	if err := a.prepareMinecraftFiles(enrollResp.Modpack); err != nil {
		return err
	}

	// 6. Start Minecraft server process
	if err := a.startMinecraft(launchCmd); err != nil {
		return fmt.Errorf("start minecraft: %w", err)
	}

	// 7. Wait for Minecraft readiness (modpacks can take up to 5 minutes on cold start)
	readyTimeout := 180 * time.Second
	if enrollResp.Modpack != nil && enrollResp.Modpack.Loader.Kind != "" && enrollResp.Modpack.Loader.Kind != "vanilla" {
		readyTimeout = 300 * time.Second
	}
	if err := a.waitReady(ctx, readyTimeout); err != nil {
		_ = a.stopMinecraftGracefully()
		return fmt.Errorf("wait minecraft ready: %w", err)
	}
	log.Printf("[agent] minecraft is READY on port %d", a.cfg.ServerPort)

	if enrollResp.ContinuityNote != "" {
		a.sendConsole(enrollResp.ContinuityNote)
	}

	if err := a.reportReady(ctx); err != nil {
		return fmt.Errorf("report ready: %w", err)
	}

	// 8. Heartbeat + local lease watchdog loop
	stopReason := a.runWatchdogLoop(ctx, 2*time.Second)

	// 9. Graceful save-all + stop
	if err := a.stopMinecraftGracefully(); err != nil {
		log.Printf("[agent] graceful stop warning: %v", err)
	}

	// 10. Snapshot world/state (excluding re-downloadable runtime jars/libraries/mods when modpack is active)
	excludeRuntime := enrollResp.Modpack != nil
	if err := a.saveAndCommitSnapshot(ctx, stopReason, excludeRuntime); err != nil {
		return fmt.Errorf("save snapshot: %w", err)
	}
	log.Printf("[agent] snapshot committed (manifest-last); ready for VM release")
	return nil
}

type LaunchSpec struct {
	Command string
	Args    []string
}

func (a *Agent) setupRuntime(ctx context.Context, enrollResp *EnrollResponse) (LaunchSpec, error) {
	loaderKind := "vanilla"
	var loader LoaderSpec
	if enrollResp.Modpack != nil && enrollResp.Modpack.Loader.Kind != "" {
		loader = enrollResp.Modpack.Loader
		loaderKind = strings.ToLower(loader.Kind)
	}

	switch loaderKind {
	case "vanilla":
		jarURL := enrollResp.ServerJarURL
		expect := HashExpect{SHA256: enrollResp.ServerJarSHA256}
		if loader.JarURL != "" {
			jarURL = loader.JarURL
			expect = HashExpect{SHA256: loader.JarSHA256, SHA1: loader.JarSHA1}
		}
		if err := a.downloadVerified(ctx, jarURL, a.serverJarPath, expect); err != nil {
			return LaunchSpec{}, fmt.Errorf("download vanilla server.jar: %w", err)
		}
		log.Printf("[agent] vanilla server.jar verified")
		return LaunchSpec{
			Command: a.cfg.JavaPath,
			Args:    []string{"-Xms512M", "-Xmx" + a.cfg.Xmx, "-jar", a.serverJarPath, "nogui"},
		}, nil

	case "fabric":
		if loader.JarURL == "" {
			return LaunchSpec{}, errors.New("fabric loader missing jarUrl")
		}
		fabricJar := filepath.Join(a.worldDir, "fabric-server-launch.jar")
		if err := a.downloadVerified(ctx, loader.JarURL, fabricJar, HashExpect{SHA256: loader.JarSHA256, SHA1: loader.JarSHA1}); err != nil {
			return LaunchSpec{}, fmt.Errorf("download fabric server jar: %w", err)
		}
		log.Printf("[agent] fabric server launcher jar ready (%s)", loader.Version)
		return LaunchSpec{
			Command: a.cfg.JavaPath,
			Args:    []string{"-Xms512M", "-Xmx" + a.cfg.Xmx, "-jar", fabricJar, "nogui"},
		}, nil

	case "forge", "neoforge":
		if loader.JarURL == "" {
			return LaunchSpec{}, fmt.Errorf("%s loader missing installer jarUrl", loaderKind)
		}
		installerJar := filepath.Join(a.cfg.WorkDir, fmt.Sprintf("%s-installer.jar", loaderKind))
		if err := a.downloadVerified(ctx, loader.JarURL, installerJar, HashExpect{SHA256: loader.JarSHA256, SHA1: loader.JarSHA1}); err != nil {
			return LaunchSpec{}, fmt.Errorf("download %s installer: %w", loaderKind, err)
		}
		log.Printf("[agent] running %s --installServer (version=%s)", loaderKind, loader.Version)
		installCmd := exec.CommandContext(ctx, a.cfg.JavaPath, "-jar", installerJar, "--installServer")
		installCmd.Dir = a.worldDir
		out, err := installCmd.CombinedOutput()
		if err != nil {
			tail := string(out)
			if len(tail) > 1200 {
				tail = tail[len(tail)-1200:]
			}
			return LaunchSpec{}, fmt.Errorf("%s --installServer failed: %w: %s", loaderKind, err, tail)
		}
		_ = os.Remove(installerJar)
		return a.resolveForgeLaunchSpec(loaderKind)

	default:
		return LaunchSpec{}, fmt.Errorf("unsupported loader kind: %s", loaderKind)
	}
}

func (a *Agent) resolveForgeLaunchSpec(loaderKind string) (LaunchSpec, error) {
	// Modern Forge (1.17+) and NeoForge generate libraries/.../unix_args.txt + user_jvm_args.txt.
	var unixArgsPath string
	_ = filepath.Walk(filepath.Join(a.worldDir, "libraries"), func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && info.Name() == "unix_args.txt" {
			unixArgsPath = p
		}
		return nil
	})
	if unixArgsPath != "" {
		relArgs, err := filepath.Rel(a.worldDir, unixArgsPath)
		if err != nil {
			relArgs = unixArgsPath
		}
		jvmArgsFile := filepath.Join(a.worldDir, "user_jvm_args.txt")
		_ = os.WriteFile(jvmArgsFile, []byte(fmt.Sprintf("-Xms512M\n-Xmx%s\n", a.cfg.Xmx)), 0o644)
		log.Printf("[agent] %s launch via @user_jvm_args.txt @%s", loaderKind, relArgs)
		return LaunchSpec{
			Command: a.cfg.JavaPath,
			Args:    []string{"@user_jvm_args.txt", "@" + relArgs, "nogui"},
		}, nil
	}

	// Legacy Forge (e.g. 1.12.2 / 1.16.5) emits a forge-*.jar in the working directory
	matches, _ := filepath.Glob(filepath.Join(a.worldDir, "forge-*.jar"))
	sort.Strings(matches)
	for _, m := range matches {
		if !strings.Contains(filepath.Base(m), "installer") {
			log.Printf("[agent] legacy forge launch via %s", filepath.Base(m))
			return LaunchSpec{
				Command: a.cfg.JavaPath,
				Args:    []string{"-Xms512M", "-Xmx" + a.cfg.Xmx, "-jar", m, "nogui"},
			}, nil
		}
	}
	return LaunchSpec{}, fmt.Errorf("could not locate %s server launcher artifacts after --installServer", loaderKind)
}

func (a *Agent) applyModpack(ctx context.Context, pack *ModpackSpec) error {
	// 1. Download & extract lean bundle (overrides, configs, kubejs, non-distributable fallback mods)
	if pack.BundleURL != "" {
		bundlePath := filepath.Join(a.cfg.WorkDir, "bundle.zip")
		if err := a.downloadVerified(ctx, pack.BundleURL, bundlePath, HashExpect{SHA256: pack.BundleSHA256}); err != nil {
			return fmt.Errorf("download lean bundle: %w", err)
		}
		if err := extractLeanBundleZip(bundlePath, a.worldDir); err != nil {
			return fmt.Errorf("extract lean bundle: %w", err)
		}
		_ = os.Remove(bundlePath)
		log.Printf("[agent] extracted lean server bundle into %s", a.worldDir)
	}

	// 2. Download verified remote mods concurrently directly from Modrinth/CurseForge CDN
	if len(pack.RemoteMods) > 0 {
		log.Printf("[agent] downloading %d remote mod(s) directly from official CDNs...", len(pack.RemoteMods))
		if err := a.downloadRemoteModsConcurrently(ctx, pack.RemoteMods, 6); err != nil {
			return err
		}
		log.Printf("[agent] verified all %d remote mod(s)", len(pack.RemoteMods))
	}
	return nil
}

func (a *Agent) downloadRemoteModsConcurrently(ctx context.Context, mods []ModDownload, concurrency int) error {
	if concurrency < 1 {
		concurrency = 4
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	jobs := make(chan ModDownload, len(mods))
	for _, m := range mods {
		jobs <- m
	}
	close(jobs)

	var wg sync.WaitGroup
	var errOnce sync.Once
	var firstErr error

	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for m := range jobs {
				if ctx.Err() != nil {
					return
				}
				rel, err := sanitizeRelativeGamePath(m.Path)
				if err != nil {
					errOnce.Do(func() {
						firstErr = fmt.Errorf("invalid remote mod path %q: %w", m.Path, err)
						cancel()
					})
					return
				}
				dest := filepath.Join(a.worldDir, rel)
				if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
					errOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
				expect := HashExpect{SHA256: m.SHA256, SHA512: m.SHA512, SHA1: m.SHA1, SizeBytes: m.SizeBytes}
				if err := a.downloadVerified(ctx, m.URL, dest, expect); err != nil {
					errOnce.Do(func() {
						firstErr = fmt.Errorf("download mod %s: %w", rel, err)
						cancel()
					})
					return
				}
			}
		}()
	}
	wg.Wait()
	return firstErr
}

func sanitizeRelativeGamePath(raw string) (string, error) {
	cleaned := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(raw, "\\", "/")))
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "/") || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
		return "", errors.New("path traversal not allowed")
	}
	return filepath.FromSlash(cleaned), nil
}

func extractLeanBundleZip(zipPath, destDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()

	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}

	for _, f := range zr.File {
		name := filepath.ToSlash(f.Name)
		if f.FileInfo().IsDir() {
			continue
		}
		// Skip metadata entries; only extract `instance/*` or `overrides/*` or allowed game paths
		var rel string
		switch {
		case strings.HasPrefix(name, "instance/"):
			rel = strings.TrimPrefix(name, "instance/")
		case strings.HasPrefix(name, "overrides/"):
			rel = strings.TrimPrefix(name, "overrides/")
		case strings.HasPrefix(name, "server-overrides/"):
			rel = strings.TrimPrefix(name, "server-overrides/")
		case strings.HasPrefix(name, "mods/") ||
			strings.HasPrefix(name, "config/") ||
			strings.HasPrefix(name, "defaultconfigs/") ||
			strings.HasPrefix(name, "kubejs/") ||
			strings.HasPrefix(name, "scripts/") ||
			strings.HasPrefix(name, "datapacks/") ||
			strings.HasPrefix(name, "global_packs/") ||
			strings.HasPrefix(name, "openloader/") ||
			strings.HasPrefix(name, "paxi/") ||
			name == "server.properties" ||
			name == "server-icon.png":
			rel = name
		default:
			continue
		}

		safeRel, err := sanitizeRelativeGamePath(rel)
		if err != nil {
			return fmt.Errorf("unsafe zip path %s: %w", f.Name, err)
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink not allowed in bundle: %s", f.Name)
		}
		target := filepath.Join(absDest, safeRel)
		if !strings.HasPrefix(target, absDest+string(os.PathSeparator)) {
			return fmt.Errorf("zip entry escapes destDir: %s", f.Name)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, 256*1024*1024))
		closeErr := out.Close()
		rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func (a *Agent) runWatchdogLoop(ctx context.Context, interval time.Duration) string {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return "signal"
		case <-ticker.C:
			if time.Now().UnixMilli() >= a.getLeaseExpiresAt() {
				log.Printf("[agent] funded lease expired locally; initiating autonomous stop")
				return "lease_expired"
			}
			hb, err := a.heartbeat(ctx)
			if err != nil {
				log.Printf("[agent] heartbeat warning: %v", err)
				continue
			}
			if hb.LeaseExpiresAt > a.getLeaseExpiresAt() {
				a.setLeaseExpiresAt(hb.LeaseExpiresAt)
			}
			if hb.DesiredState == "stop" {
				log.Printf("[agent] received desiredState=stop from control plane")
				return "requested_stop"
			}
		}
		a.mu.Lock()
		exited := a.mcExited
		a.mu.Unlock()
		if exited {
			return "process_exited"
		}
	}
}

func (a *Agent) enroll(ctx context.Context) (*EnrollResponse, error) {
	body, _ := json.Marshal(map[string]string{
		"allocationId":    a.cfg.AllocationID,
		"instanceId":      a.cfg.InstanceID,
		"enrollmentToken": a.cfg.EnrollmentToken,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.ControlPlaneURL+"/internal/dedicated-v1/enroll", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, fmt.Errorf("status %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	var out EnrollResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (a *Agent) reportReady(ctx context.Context) error {
	return a.postAuthedJSON(ctx, "/internal/dedicated-v1/ready", map[string]any{
		"allocationId": a.cfg.AllocationID,
		"serverPort":   a.cfg.ServerPort,
	}, nil)
}

func (a *Agent) heartbeat(ctx context.Context) (*HeartbeatResponse, error) {
	var out HeartbeatResponse
	err := a.postAuthedJSON(ctx, "/internal/dedicated-v1/heartbeat", map[string]any{
		"allocationId": a.cfg.AllocationID,
		"ready":        true,
	}, &out)
	return &out, err
}

func (a *Agent) saveAndCommitSnapshot(ctx context.Context, stopReason string, excludeRuntime bool) error {
	archivePath := filepath.Join(a.cfg.WorkDir, "snapshot.tar.gz")
	archiveSHA, archiveSize, err := createTarGz(a.worldDir, archivePath, excludeRuntime)
	if err != nil {
		return err
	}
	defer os.Remove(archivePath)

	var grant SaveUploadGrant
	if err := a.postAuthedJSON(ctx, "/internal/dedicated-v1/snapshot/prepare", map[string]any{
		"allocationId": a.cfg.AllocationID,
		"sha256":       archiveSHA,
		"sizeBytes":    archiveSize,
	}, &grant); err != nil {
		return err
	}

	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, grant.UploadURL, f)
	if err != nil {
		return err
	}
	putReq.ContentLength = archiveSize
	putReq.Header.Set("Content-Type", "application/gzip")
	for k, v := range grant.Headers {
		putReq.Header.Set(k, v)
	}
	if putReq.Header.Get("x-ms-blob-type") == "" && strings.Contains(grant.UploadURL, ".blob.core.windows.net") {
		putReq.Header.Set("x-ms-blob-type", "BlockBlob")
	}
	resp, err := a.httpClient.Do(putReq)
	if err != nil {
		return fmt.Errorf("upload snapshot: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("upload snapshot status %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}

	return a.postAuthedJSON(ctx, "/internal/dedicated-v1/snapshot/commit", map[string]any{
		"allocationId": a.cfg.AllocationID,
		"revisionId":   grant.RevisionID,
		"sha256":       archiveSHA,
		"sizeBytes":    archiveSize,
		"stopReason":   stopReason,
	}, nil)
}

func (a *Agent) postAuthedJSON(ctx context.Context, path string, payload any, out any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.cfg.ControlPlaneURL+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.agentToken)
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("%s status %d: %s", path, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

type HashExpect struct {
	SHA256    string
	SHA512    string
	SHA1      string
	SizeBytes int64
}

func (h HashExpect) matchesFile(path string) bool {
	if h.SHA256 == "" && h.SHA512 == "" && h.SHA1 == "" {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var algo hash.Hash
	var expected string
	switch {
	case h.SHA256 != "":
		algo = sha256.New()
		expected = strings.ToLower(h.SHA256)
	case h.SHA512 != "":
		algo = sha512.New()
		expected = strings.ToLower(h.SHA512)
	case h.SHA1 != "":
		algo = sha1.New()
		expected = strings.ToLower(h.SHA1)
	}
	n, err := io.Copy(algo, f)
	if err != nil {
		return false
	}
	if h.SizeBytes > 0 && n != h.SizeBytes {
		return false
	}
	return hex.EncodeToString(algo.Sum(nil)) == expected
}

func (a *Agent) downloadVerified(ctx context.Context, url, dest string, expect HashExpect) error {
	if expect.matchesFile(dest) {
		return nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "XMCL-Dedicated-Agent/1.0")
	if a.agentToken != "" && strings.HasPrefix(url, a.cfg.ControlPlaneURL) {
		req.Header.Set("Authorization", "Bearer "+a.agentToken)
	}
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s status %d", url, resp.StatusCode)
	}
	tmp := dest + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	h256 := sha256.New()
	h512 := sha512.New()
	h1 := sha1.New()
	n, err := io.Copy(io.MultiWriter(f, h256, h512, h1), resp.Body)
	if err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if expect.SizeBytes > 0 && n != expect.SizeBytes {
		os.Remove(tmp)
		return fmt.Errorf("size mismatch: expected %d got %d", expect.SizeBytes, n)
	}
	if expect.SHA256 != "" {
		got := hex.EncodeToString(h256.Sum(nil))
		if got != strings.ToLower(expect.SHA256) {
			os.Remove(tmp)
			return fmt.Errorf("sha256 mismatch: expected %s got %s", expect.SHA256, got)
		}
	}
	if expect.SHA512 != "" {
		got := hex.EncodeToString(h512.Sum(nil))
		if got != strings.ToLower(expect.SHA512) {
			os.Remove(tmp)
			return fmt.Errorf("sha512 mismatch: expected %s got %s", expect.SHA512, got)
		}
	}
	if expect.SHA1 != "" {
		got := hex.EncodeToString(h1.Sum(nil))
		if got != strings.ToLower(expect.SHA1) {
			os.Remove(tmp)
			return fmt.Errorf("sha1 mismatch: expected %s got %s", expect.SHA1, got)
		}
	}
	return os.Rename(tmp, dest)
}

func (a *Agent) prepareMinecraftFiles(pack *ModpackSpec) error {
	if err := os.WriteFile(filepath.Join(a.worldDir, "eula.txt"), []byte("eula=true\n"), 0o644); err != nil {
		return err
	}
	propsPath := filepath.Join(a.worldDir, "server.properties")
	if _, err := os.Stat(propsPath); errors.Is(err, os.ErrNotExist) {
		onlineMode := true
		motd := "XMCL Dedicated Server"
		maxPlayers := 10
		viewDistance := 10
		if pack != nil {
			if pack.OnlineMode != nil {
				onlineMode = *pack.OnlineMode
			}
			if pack.Motd != "" {
				motd = pack.Motd
			}
			if pack.MaxPlayers > 0 {
				maxPlayers = pack.MaxPlayers
			}
			if pack.ViewDistance > 0 {
				viewDistance = pack.ViewDistance
			}
		}
		props := fmt.Sprintf(strings.Join([]string{
			"server-port=%d",
			"online-mode=%t",
			"motd=%s",
			"view-distance=%d",
			"simulation-distance=8",
			"spawn-protection=0",
			"max-players=%d",
			"enable-rcon=false",
		}, "\n")+"\n", a.cfg.ServerPort, onlineMode, motd, viewDistance, maxPlayers)
		if err := os.WriteFile(propsPath, []byte(props), 0o644); err != nil {
			return err
		}
	}
	return nil
}

func (a *Agent) startMinecraft(spec LaunchSpec) error {
	log.Printf("[agent] starting minecraft: %s %s", spec.Command, strings.Join(spec.Args, " "))
	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = a.worldDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return err
	}
	a.mu.Lock()
	a.cmd = cmd
	a.stdin = stdin
	a.mu.Unlock()

	go func() {
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			line := scanner.Text()
			log.Printf("[mc] %s", line)
			a.mu.Lock()
			a.consoleLines = append(a.consoleLines, line)
			if strings.Contains(line, ")! For help, type") {
				a.mcReady = true
			}
			if strings.Contains(line, "Saved the game") {
				select {
				case a.saveConfirmed <- struct{}{}:
				default:
				}
			}
			a.mu.Unlock()
		}
		err := cmd.Wait()
		a.mu.Lock()
		a.mcExited = true
		if err != nil {
			a.mcExitErr = err.Error()
		}
		a.mu.Unlock()
		log.Printf("[agent] minecraft process exited (err=%v)", err)
	}()
	return nil
}

func (a *Agent) waitReady(ctx context.Context, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		a.mu.Lock()
		ready := a.mcReady
		exited := a.mcExited
		exitErr := a.mcExitErr
		a.mu.Unlock()
		if ready {
			return nil
		}
		if exited {
			return fmt.Errorf("minecraft exited before ready: %s", exitErr)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
	return errors.New("timed out waiting for minecraft server readiness")
}

func (a *Agent) sendConsole(cmd string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stdin != nil {
		_, _ = io.WriteString(a.stdin, cmd+"\n")
	}
}

func (a *Agent) stopMinecraftGracefully() error {
	a.mu.Lock()
	exited := a.mcExited
	cmd := a.cmd
	a.mu.Unlock()
	if exited || cmd == nil {
		return nil
	}

	a.sendConsole("save-all flush")
	select {
	case <-a.saveConfirmed:
		log.Printf("[agent] observed Minecraft 'Saved the game'")
	case <-time.After(15 * time.Second):
		log.Printf("[agent] save-all flush confirmation timeout; proceeding with stop")
	}

	a.sendConsole("stop")
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		a.mu.Lock()
		done := a.mcExited
		a.mu.Unlock()
		if done {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	if cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		time.Sleep(5 * time.Second)
		_ = cmd.Process.Kill()
	}
	return errors.New("forced minecraft shutdown after timeout")
}

func (a *Agent) getLeaseExpiresAt() int64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.leaseExpiresAt
}

func (a *Agent) setLeaseExpiresAt(v int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.leaseExpiresAt = v
}

func shouldSkipSnapshotEntry(rel string, excludeRuntime bool) bool {
	if rel == "session.lock" || strings.HasSuffix(rel, "/session.lock") {
		return true
	}
	if strings.HasPrefix(rel, "logs/") || strings.HasPrefix(rel, "crash-reports/") || rel == "logs" || rel == "crash-reports" {
		return true
	}
	if !excludeRuntime {
		return false
	}
	// When a declarative modpack spec is attached, re-downloadable binaries and mods are
	// rehydrated from official CDNs + lean bundle on each boot, keeping world snapshots tiny!
	top := strings.SplitN(rel, "/", 2)[0]
	switch top {
	case "mods", "libraries", "versions", ".fabric", "cache", "fabric-server-launch.jar", "server.jar":
		return true
	}
	if strings.HasSuffix(rel, ".jar") && !strings.Contains(rel, "/") {
		return true
	}
	return false
}

func createTarGz(srcDir, outPath string, excludeRuntime bool) (string, int64, error) {
	f, err := os.Create(outPath)
	if err != nil {
		return "", 0, err
	}
	h := sha256.New()
	mw := io.MultiWriter(f, h)
	gz := gzip.NewWriter(mw)
	tw := tar.NewWriter(gz)

	err = filepath.Walk(srcDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil || rel == "." {
			return err
		}
		rel = filepath.ToSlash(rel)
		if shouldSkipSnapshotEntry(rel, excludeRuntime) {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = rel
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(tw, in)
		in.Close()
		return copyErr
	})
	if err != nil {
		tw.Close()
		gz.Close()
		f.Close()
		return "", 0, err
	}
	if err := tw.Close(); err != nil {
		gz.Close()
		f.Close()
		return "", 0, err
	}
	if err := gz.Close(); err != nil {
		f.Close()
		return "", 0, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return "", 0, err
	}
	if err := f.Close(); err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), st.Size(), nil
}

func extractTarGz(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		clean := filepath.Clean(hdr.Name)
		if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return fmt.Errorf("unsafe archive path: %s", hdr.Name)
		}
		target := filepath.Join(absDest, clean)
		if !strings.HasPrefix(target, absDest+string(os.PathSeparator)) && target != absDest {
			return fmt.Errorf("archive path escapes dest: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, os.FileMode(hdr.Mode)&0o755)
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, tr); err != nil {
				out.Close()
				return err
			}
			if err := out.Close(); err != nil {
				return err
			}
		}
	}
	return nil
}
