package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Config struct {
	ControlPlaneURL  string `json:"controlPlaneUrl"`
	AllocationID     string `json:"allocationId"`
	InstanceID       string `json:"instanceId"`
	EnrollmentToken  string `json:"enrollmentToken"`
	WorkDir          string `json:"workDir"`
	JavaPath         string `json:"javaPath"`
	Xmx              string `json:"xmx"`
	ServerPort       int    `json:"serverPort"`
	MaxUptimeSeconds int    `json:"maxUptimeSeconds,omitempty"`
}

const defaultMaxUptime = 24 * time.Hour

type LoaderSpec struct {
	Kind      string `json:"kind"` // "vanilla" | "fabric" | "forge" | "neoforge" | "paper" | "quilt"
	Version   string `json:"version,omitempty"`
	JarURL    string `json:"jarUrl,omitempty"`
	JarSHA256 string `json:"jarSha256,omitempty"`
	JarSHA1   string `json:"jarSha1,omitempty"`
	MainJar   string `json:"mainJar,omitempty"`
}

type ServerSettings struct {
	OnlineMode       *bool  `json:"onlineMode,omitempty"`
	Motd             string `json:"motd,omitempty"`
	MaxPlayers       int    `json:"maxPlayers,omitempty"`
	ViewDistance     int    `json:"viewDistance,omitempty"`
	Difficulty       string `json:"difficulty,omitempty"`
	Gamemode         string `json:"gamemode,omitempty"`
	Pvp              *bool  `json:"pvp,omitempty"`
	WhitelistEnabled *bool  `json:"whitelistEnabled,omitempty"`
}

type PendingCommand struct {
	CommandID string `json:"commandId"`
	Command   string `json:"command"`
	CreatedAt string `json:"createdAt,omitempty"`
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
	AgentToken          string          `json:"agentToken"`
	ServerJarURL        string          `json:"serverJarUrl"`
	ServerJarSHA256     string          `json:"serverJarSha256"`
	RestoreURL          string          `json:"restoreUrl,omitempty"`
	RestoreSHA256       string          `json:"restoreSha256,omitempty"`
	Modpack             *ModpackSpec    `json:"modpack,omitempty"`
	ServerSettings      *ServerSettings `json:"serverSettings,omitempty"`
	IdleAutoStopMinutes int             `json:"idleAutoStopMinutes,omitempty"`
	LeaseExpiresAt      int64           `json:"leaseExpiresAt"`
	ContinuityNote      string          `json:"continuityNote,omitempty"`
}

type HeartbeatResponse struct {
	DesiredState        string           `json:"desiredState"` // "running" | "stop"
	LeaseExpiresAt      int64            `json:"leaseExpiresAt"`
	PendingCommands     []PendingCommand `json:"pendingCommands,omitempty"`
	IdleAutoStopMinutes int              `json:"idleAutoStopMinutes,omitempty"`
}

type SaveUploadGrant struct {
	RecoveryOnly bool              `json:"recoveryOnly"`
	RevisionID   string            `json:"revisionId"`
	UploadURL    string            `json:"uploadUrl"`
	Headers      map[string]string `json:"headers,omitempty"`
}

type Agent struct {
	cfg            Config
	httpClient     *http.Client
	downloadClient *http.Client
	agentToken     string

	mu                  sync.Mutex
	cmd                 *exec.Cmd
	stdin               io.WriteCloser
	mcReady             bool
	mcExited            bool
	mcExitErr           string
	mcExitCode          *int
	mcExitSignal        string
	mcOOMKilled         bool
	agentKilled         bool
	leaseExpiresAt      int64
	saveConfirmed       chan struct{}
	exited              chan struct{}
	flushStarted        bool
	flushAfter          time.Time
	consoleLines        []string
	unsentConsoleLines  []string
	ackedCommandIDs     []string
	onlinePlayers       map[string]struct{}
	idleSince           time.Time
	idleAutoStopMinutes int
	serverJarPath       string
	worldDir            string
}

type DiagnosticFile struct {
	Name      string `json:"name"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated,omitempty"`
}

type DiagnosticsPayload struct {
	CapturedAt    string           `json:"capturedAt"`
	Reason        string           `json:"reason,omitempty"`
	ExitCode      *int             `json:"exitCode,omitempty"`
	Signal        string           `json:"signal,omitempty"`
	OOMKilled     bool             `json:"oomKilled,omitempty"`
	LatestLogTail []string         `json:"latestLogTail,omitempty"`
	DebugLogTail  []string         `json:"debugLogTail,omitempty"`
	CrashReports  []DiagnosticFile `json:"crashReports,omitempty"`
	HsErrLog      *DiagnosticFile  `json:"hsErrLog,omitempty"`
	Mods          []string         `json:"mods,omitempty"`
}

func loadAgentConfig(cfgPath string) (Config, error) {
	var raw []byte
	switch {
	case strings.TrimSpace(os.Getenv("XMCL_AGENT_CONFIG_JSON")) != "":
		raw = []byte(strings.TrimSpace(os.Getenv("XMCL_AGENT_CONFIG_JSON")))
	case strings.TrimSpace(os.Getenv("XMCL_AGENT_CONFIG_B64")) != "":
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(os.Getenv("XMCL_AGENT_CONFIG_B64")))
		if err != nil {
			return Config{}, fmt.Errorf("decode XMCL_AGENT_CONFIG_B64: %w", err)
		}
		raw = decoded
	default:
		var err error
		raw, err = os.ReadFile(cfgPath)
		if err != nil {
			return Config{}, fmt.Errorf("read config: %w", err)
		}
	}

	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return Config{}, fmt.Errorf("parse config: %w", err)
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
	return cfg, nil
}

// The sole consumer can block in stderr without holding the standard logger lock.
// Bound queued bytes as well as the number of lines. The console parser runs separately.
type logQueue chan []byte

func (q logQueue) Write(p []byte) (int, error) {
	if len(p) <= 64*1024 && len(q) < cap(q) {
		select {
		case q <- bytes.Clone(p):
		default:
		}
	}
	return len(p), nil
}

func installLogs(dst io.Writer) func() {
	q := make(logQueue, 128)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for p := range q {
			_, _ = dst.Write(p)
		}
	}()
	log.SetOutput(q)
	return func() {
		// SetOutput synchronizes with the logger's writes, not the blocking stderr consumer.
		log.SetOutput(io.Discard)
		close(q)
		select {
		case <-done:
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func main() {
	drain := installLogs(os.Stderr)

	cfgPath := flag.String("config", "/etc/xmcl-dedicated/agent.json", "agent config path")
	flag.Parse()

	cfg, err := loadAgentConfig(*cfgPath)
	if err != nil {
		log.Printf("%v", err)
		drain()
		os.Exit(1)
	}

	agent := &Agent{
		cfg:        cfg,
		httpClient: &http.Client{Timeout: 120 * time.Second},
		downloadClient: &http.Client{
			Timeout: 10 * time.Minute,
			Transport: &http.Transport{
				ResponseHeaderTimeout: 60 * time.Second,
				TLSHandshakeTimeout:   30 * time.Second,
				IdleConnTimeout:       90 * time.Second,
				MaxIdleConns:          64,
				MaxIdleConnsPerHost:   32,
				ForceAttemptHTTP2:     true,
			},
		},

		onlinePlayers: make(map[string]struct{}),
		serverJarPath: filepath.Join(cfg.WorkDir, "server.jar"),
		worldDir:      filepath.Join(cfg.WorkDir, "game"),
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := agent.Run(ctx); err != nil {
		log.Printf("agent failed: %v", err)
		drain()
		os.Exit(1)
	}
	log.Printf("agent exited cleanly")
	drain()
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
	a.mu.Lock()
	a.idleAutoStopMinutes = enrollResp.IdleAutoStopMinutes
	a.mu.Unlock()
	log.Printf("[agent] enrolled successfully, leaseExpiresAt=%d, idleAutoStopMinutes=%d", a.leaseExpiresAt, enrollResp.IdleAutoStopMinutes)

	reportPreReadyFailure := func(phaseErr error) error {
		log.Printf("[agent] pre-ready failure: %v; reporting to control plane and exiting cleanly to avoid restart loop", phaseErr)
		failureCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = a.reportFailure(failureCtx, phaseErr.Error())
		return nil
	}

	// 2-4. Download runtime + lean modpack bundle/remote mods + canonical world snapshot concurrently
	// (extraction happens in deterministic order after downloads complete: runtime -> bundle -> restore).
	prepStart := time.Now()
	var (
		launchCmd           LaunchSpec
		runtimeErr          error
		modpackErr          error
		restoreErr          error
		restorePath         string
		prepWG              sync.WaitGroup
		prepCtx, cancelPrep = context.WithCancel(ctx)
	)
	defer cancelPrep()

	prepWG.Add(1)
	go func() {
		defer prepWG.Done()
		t := time.Now()
		launchCmd, runtimeErr = a.setupRuntime(prepCtx, enrollResp)
		if runtimeErr != nil {
			cancelPrep()
		} else {
			log.Printf("[agent] phase=setup_runtime duration=%s", time.Since(t).Round(time.Millisecond))
		}
	}()

	if enrollResp.Modpack != nil {
		prepWG.Add(1)
		go func() {
			defer prepWG.Done()
			t := time.Now()
			modpackErr = a.applyModpack(prepCtx, enrollResp.Modpack)
			if modpackErr != nil {
				cancelPrep()
			} else {
				log.Printf("[agent] phase=apply_modpack duration=%s", time.Since(t).Round(time.Millisecond))
			}
		}()
	}

	if enrollResp.RestoreURL != "" {
		restorePath = filepath.Join(a.cfg.WorkDir, "restore.tar.gz")
		prepWG.Add(1)
		go func() {
			defer prepWG.Done()
			t := time.Now()
			restoreErr = a.downloadVerified(prepCtx, enrollResp.RestoreURL, restorePath, HashExpect{SHA256: enrollResp.RestoreSHA256})
			if restoreErr != nil {
				cancelPrep()
			} else {
				log.Printf("[agent] phase=download_restore duration=%s", time.Since(t).Round(time.Millisecond))
			}
		}()
	}

	prepWG.Wait()
	if runtimeErr != nil {
		return reportPreReadyFailure(fmt.Errorf("setup runtime: %w", runtimeErr))
	}
	if modpackErr != nil {
		return reportPreReadyFailure(fmt.Errorf("apply modpack: %w", modpackErr))
	}
	if restoreErr != nil {
		return reportPreReadyFailure(fmt.Errorf("download restore archive: %w", restoreErr))
	}
	log.Printf("[agent] phase=prep_downloads_total duration=%s", time.Since(prepStart).Round(time.Millisecond))

	// Extract canonical world snapshot after runtime & modpack files are in place
	// so persisted world/ and server state overlay cleanly.
	if restorePath != "" {
		extractStart := time.Now()
		if err := extractTarGz(restorePath, a.worldDir); err != nil {
			return reportPreReadyFailure(fmt.Errorf("extract restore archive: %w", err))
		}
		_ = os.Remove(restorePath)
		log.Printf("[agent] phase=extract_restore duration=%s dir=%s", time.Since(extractStart).Round(time.Millisecond), a.worldDir)
	}

	// 5. Write eula.txt and merge/update managed server.properties keys on every boot
	if err := a.prepareMinecraftFiles(enrollResp.Modpack, enrollResp.ServerSettings); err != nil {
		return reportPreReadyFailure(err)
	}

	if ctx.Err() != nil {
		return reportPreReadyFailure(ctx.Err())
	}
	// 6. Start Minecraft server process
	mcStart := time.Now()
	if err := a.startMinecraft(launchCmd); err != nil {
		return reportPreReadyFailure(fmt.Errorf("start minecraft: %w", err))
	}

	// 7. Wait for Minecraft readiness (modpacks can take up to 5 minutes on cold start)
	readyTimeout := 180 * time.Second
	if enrollResp.Modpack != nil && enrollResp.Modpack.Loader.Kind != "" && enrollResp.Modpack.Loader.Kind != "vanilla" {
		readyTimeout = 300 * time.Second
	}
	if err := a.waitReady(ctx, readyTimeout); err != nil {
		log.Printf("[agent] not ready: %v", err)
		reason := "process_exited"
		if ctx.Err() != nil {
			reason = "signal"
		}
		return a.finish(reason, enrollResp.Modpack != nil, true)
	}
	log.Printf("[agent] phase=minecraft_boot_to_ready duration=%s port=%d", time.Since(mcStart).Round(time.Millisecond), a.cfg.ServerPort)

	a.mu.Lock()
	if len(a.onlinePlayers) == 0 {
		a.idleSince = time.Now()
	}
	a.mu.Unlock()

	if enrollResp.ContinuityNote != "" {
		if !a.sendBounded(ctx, enrollResp.ContinuityNote) {
			return a.finish("signal", enrollResp.Modpack != nil, true)
		}
	}

	if err := a.reportReady(ctx); err != nil {
		reason := "requested_stop"
		if ctx.Err() != nil {
			reason = "signal"
		}
		return a.finish(reason, enrollResp.Modpack != nil, true)
	}
	return a.finish(a.runWatchdogLoop(ctx, 2*time.Second), enrollResp.Modpack != nil, false)
}

type LaunchSpec struct {
	Command string
	Args    []string
}

func (a *Agent) jvmTmpDir() (string, error) {
	tmpDir := filepath.Join(a.cfg.WorkDir, "tmp")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return "", err
	}
	return tmpDir, nil
}

func (a *Agent) jvmBaseArgs() []string {
	tmpDir, err := a.jvmTmpDir()
	args := []string{
		"-Xms512M",
		"-Xmx" + a.cfg.Xmx,
		// G1GC / Aikar-aligned flags for low-pause Minecraft server GC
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
	if err == nil && tmpDir != "" {
		// Systemd runs the agent with ProtectSystem=strict, making /tmp read-only
		// unless explicitly allowed; point JVM & sqlite-jdbc (e.g. DistantHorizons)
		// to a writable directory inside WorkDir.
		args = append(args, "-Djava.io.tmpdir="+tmpDir, "-Dorg.sqlite.tmpdir="+tmpDir)
	}
	return args
}

func (a *Agent) setupRuntime(ctx context.Context, enrollResp *EnrollResponse) (LaunchSpec, error) {
	loaderKind := "vanilla"
	var loader LoaderSpec
	if enrollResp.Modpack != nil && enrollResp.Modpack.Loader.Kind != "" {
		loader = enrollResp.Modpack.Loader
		loaderKind = strings.ToLower(loader.Kind)
	}
	baseArgs := a.jvmBaseArgs()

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
			Args:    append(append([]string{}, baseArgs...), "-jar", a.serverJarPath, "nogui"),
		}, nil

	case "paper":
		if loader.JarURL == "" {
			return LaunchSpec{}, errors.New("paper loader missing jarUrl")
		}
		paperJar := filepath.Join(a.worldDir, "paper-server.jar")
		if err := a.downloadVerified(ctx, loader.JarURL, paperJar, HashExpect{SHA256: loader.JarSHA256, SHA1: loader.JarSHA1}); err != nil {
			return LaunchSpec{}, fmt.Errorf("download paper server jar: %w", err)
		}
		log.Printf("[agent] paper server jar ready (build=%s)", loader.Version)
		return LaunchSpec{
			Command: a.cfg.JavaPath,
			Args:    append(append([]string{}, baseArgs...), "-jar", paperJar, "nogui"),
		}, nil

	case "quilt":
		if loader.JarURL == "" {
			return LaunchSpec{}, errors.New("quilt loader missing jarUrl")
		}
		quiltJar := filepath.Join(a.worldDir, "quilt-server-launch.jar")
		if err := a.downloadVerified(ctx, loader.JarURL, quiltJar, HashExpect{SHA256: loader.JarSHA256, SHA1: loader.JarSHA1}); err != nil {
			return LaunchSpec{}, fmt.Errorf("download quilt server jar: %w", err)
		}
		log.Printf("[agent] quilt server launcher jar ready (%s)", loader.Version)
		return LaunchSpec{
			Command: a.cfg.JavaPath,
			Args:    append(append([]string{}, baseArgs...), "-jar", quiltJar, "nogui"),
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
			Args:    append(append([]string{}, baseArgs...), "-jar", fabricJar, "nogui"),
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
		installArgs := []string{}
		if tmpDir, err := a.jvmTmpDir(); err == nil && tmpDir != "" {
			installArgs = append(installArgs, "-Djava.io.tmpdir="+tmpDir)
		}
		installArgs = append(installArgs, "-jar", installerJar, "--installServer")
		installCmd := exec.CommandContext(ctx, a.cfg.JavaPath, installArgs...)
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
		_ = os.WriteFile(jvmArgsFile, []byte(strings.Join(a.jvmBaseArgs(), "\n")+"\n"), 0o644)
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
				Args:    append(append([]string{}, a.jvmBaseArgs()...), "-jar", m, "nogui"),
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
		dlStart := time.Now()
		log.Printf("[agent] downloading %d remote mod(s) directly from official CDNs (concurrency=16)...", len(pack.RemoteMods))
		if err := a.downloadRemoteModsConcurrently(ctx, pack.RemoteMods, 16); err != nil {
			return err
		}
		log.Printf("[agent] verified all %d remote mod(s) in %s", len(pack.RemoteMods), time.Since(dlStart).Round(time.Millisecond))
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

func (a *Agent) maxUptime() time.Duration {
	if a.cfg.MaxUptimeSeconds > 0 {
		return time.Duration(a.cfg.MaxUptimeSeconds) * time.Second
	}
	return defaultMaxUptime
}

const controlBudget = 20 * time.Second

// Equal jitter, bounded even over long outages. Schedule from completion,
// not a ticker that accumulates a pending request during slow responses.
func heartbeatDelay(interval time.Duration, failures int) time.Duration {
	if failures == 0 {
		return interval
	}
	ceiling := min(30*time.Second, interval<<min(failures, 5))
	return ceiling/2 + rand.N(ceiling/2)
}

type heartbeatResult struct {
	hb      *HeartbeatResponse
	err     error
	elapsed time.Duration
}

func (a *Agent) runWatchdogLoop(parent context.Context, interval time.Duration) string {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	end := time.Now().Add(a.maxUptime())
	check := func() string {
		if ctx.Err() != nil {
			return "signal"
		}
		select {
		case <-a.exited:
			return "process_exited"
		default:
		}
		a.mu.Lock()
		exited := a.mcExited
		a.mu.Unlock()
		if exited {
			return "process_exited"
		}
		now := time.Now()
		if !now.Before(end) {
			return "max_uptime_reached"
		}
		if now.UnixMilli() >= a.getLeaseExpiresAt() {
			return "lease_expired"
		}
		if a.shouldIdleAutoStop(now) {
			return "idle_auto_stop"
		}
		return ""
	}
	local := time.NewTicker(min(interval, 100*time.Millisecond))
	defer local.Stop()
	next := time.NewTimer(interval)
	defer next.Stop()
	responses := make(chan heartbeatResult, 1)
	commands := make(chan bool, 1)
	var recent []string
	failures := 0
	stopping := false
	for {
		if reason := check(); reason != "" {
			return reason
		}
		select {
		case <-ctx.Done():
			return "signal"
		case <-a.exited:
			return "process_exited"
		case <-local.C:
		case <-next.C:
			go func() {
				started := time.Now()
				req, done := context.WithTimeout(ctx, controlBudget)
				defer done()
				hb, err := a.heartbeat(req)
				responses <- heartbeatResult{hb, err, time.Since(started)}
			}()
		case result := <-responses:
			// A late renewal must not resurrect an already expired local lease.
			if reason := check(); reason != "" {
				return reason
			}
			if result.err != nil {
				failures++
				delay := heartbeatDelay(interval, failures)
				if failures&(failures-1) == 0 {
					log.Printf("[agent] heartbeat unconfirmed consecutive=%d elapsed_ms=%d timeout=%t retry_ms=%d", failures, result.elapsed.Milliseconds(), errors.Is(result.err, context.DeadlineExceeded), delay.Milliseconds())
				}
				next.Reset(delay)
				continue
			}
			if failures > 0 {
				log.Printf("[agent] heartbeat recovered after=%d elapsed_ms=%d", failures, result.elapsed.Milliseconds())
			}
			failures = 0
			hb := result.hb
			if hb.LeaseExpiresAt > a.getLeaseExpiresAt() {
				a.setLeaseExpiresAt(hb.LeaseExpiresAt)
			}
			a.mu.Lock()
			a.idleAutoStopMinutes = hb.IdleAutoStopMinutes
			a.mu.Unlock()
			stopping = hb.DesiredState == "stop"
			if len(hb.PendingCommands) == 0 {
				if stopping {
					return "requested_stop"
				}
				next.Reset(interval)
				continue
			}
			// Only one batch or HTTP exchange is active. The channel handoff
			// transfers ownership of recent back to the loop after each batch.
			go func() { commands <- a.executePending(ctx, hb.PendingCommands, &recent) }()
		case ok := <-commands:
			if reason := check(); reason != "" {
				return reason
			}
			if !ok {
				return "process_exited"
			}
			if stopping {
				return "requested_stop"
			}
			next.Reset(interval)
		}
	}
}

// ACKs are retried by heartbeatWithStopReason. Re-ACK redeliveries without
// repeating side effects; this is a bounded process-local window, not durable.
func (a *Agent) executePending(ctx context.Context, batch []PendingCommand, recent *[]string) bool {
	seen := make(map[string]bool, len(*recent))
	for _, id := range *recent {
		seen[id] = true
	}
	queued := make(map[string]bool)
	a.mu.Lock()
	for _, id := range a.ackedCommandIDs {
		queued[id] = true
	}
	a.mu.Unlock()
	for _, p := range batch {
		if ctx.Err() != nil {
			return false
		}
		id := p.CommandID
		if queued[id] {
			continue
		}
		if !seen[id] {
			if cmd := sanitizeCommandForConsole(p.Command); cmd != "" && !a.sendBounded(ctx, cmd) {
				return false
			}
			if id != "" {
				seen[id] = true
				*recent = append(*recent, id)
				if len(*recent) > 512 {
					*recent = (*recent)[1:]
				}
			}
		}
		if id != "" {
			queued[id] = true
			a.mu.Lock()
			a.ackedCommandIDs = append(a.ackedCommandIDs, id)
			a.mu.Unlock()
		}
	}
	return true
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
		return nil, fmt.Errorf("status %d", resp.StatusCode)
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
	return a.heartbeatWithStopReason(ctx, "")
}

func (a *Agent) heartbeatWithStopReason(ctx context.Context, stopReason string) (*HeartbeatResponse, error) {
	a.mu.Lock()
	lines := a.unsentConsoleLines
	a.unsentConsoleLines = nil
	acks := a.ackedCommandIDs
	a.ackedCommandIDs = nil
	names := make([]string, 0, len(a.onlinePlayers))
	for name := range a.onlinePlayers {
		names = append(names, name)
	}
	sort.Strings(names)
	a.mu.Unlock()

	payload := map[string]any{
		"allocationId":      a.cfg.AllocationID,
		"ready":             true,
		"onlinePlayers":     len(names),
		"onlinePlayerNames": names,
	}
	if len(lines) > 0 {
		payload["consoleLines"] = lines
	}
	if len(acks) > 0 {
		payload["ackedCommandIds"] = acks
	}
	if stopReason != "" {
		payload["stopReason"] = stopReason
	}

	var out HeartbeatResponse
	err := a.postAuthedJSON(ctx, "/internal/dedicated-v1/heartbeat", payload, &out)
	if err != nil {
		// Restore unsent lines/acks on transient failure so they aren't lost
		a.mu.Lock()
		a.unsentConsoleLines = append(lines, a.unsentConsoleLines...)
		if len(a.unsentConsoleLines) > 120 {
			a.unsentConsoleLines = a.unsentConsoleLines[len(a.unsentConsoleLines)-120:]
		}
		a.ackedCommandIDs = append(acks, a.ackedCommandIDs...)
		a.mu.Unlock()
		return nil, err
	}
	return &out, nil
}

func (a *Agent) reportFailure(ctx context.Context, errMsg string) error {
	linesCopy, diag := a.snapshotDiagnostics("startup_failed")
	payload := map[string]any{
		"allocationId": a.cfg.AllocationID,
		"error":        errMsg,
		"consoleLines": linesCopy,
		"diagnostics":  diag,
	}
	// cmd is assigned only after successful Start and retained through Wait.
	a.mu.Lock()
	if a.cmd == nil && !a.mcReady && !a.mcExited && a.mcExitCode == nil && a.mcExitErr == "" && a.mcExitSignal == "" && !a.mcOOMKilled {
		payload["jvmNeverStarted"] = true
	}
	a.mu.Unlock()
	return a.postAuthedJSON(ctx, "/internal/dedicated-v1/failed", payload, nil)
}

func (a *Agent) reportDiagnostics(ctx context.Context, reason string) error {
	linesCopy, diag := a.snapshotDiagnostics(reason)
	a.mu.Lock()
	exitErr := a.mcExitErr
	a.mu.Unlock()
	payload := map[string]any{
		"allocationId": a.cfg.AllocationID,
		"reason":       reason,
		"consoleLines": linesCopy,
		"diagnostics":  diag,
	}
	if exitErr != "" {
		payload["error"] = exitErr
	}
	return a.postAuthedJSON(ctx, "/internal/dedicated-v1/diagnostics", payload, nil)
}

func (a *Agent) snapshotDiagnostics(reason string) ([]string, *DiagnosticsPayload) {
	a.mu.Lock()
	allLines := append([]string(nil), a.consoleLines...)
	var exitCode *int
	if a.mcExitCode != nil {
		c := *a.mcExitCode
		exitCode = &c
	}
	exitSignal := a.mcExitSignal
	oomKilled := a.mcOOMKilled
	agentKilled := a.agentKilled
	a.mu.Unlock()

	tail := allLines
	if len(tail) > 40 {
		tail = tail[len(tail)-40:]
	}
	linesCopy := append([]string(nil), tail...)
	diag := collectDiagnostics(a.worldDir, allLines, exitCode, exitSignal, oomKilled)
	if diag != nil && agentKilled {
		diag.OOMKilled = false
	}
	if diag != nil && reason != "" {
		diag.Reason = reason
	}
	return linesCopy, diag
}

const (
	maxDiagnosticCrashReports = 5
	maxCrashReportBytes       = 24 * 1024
	maxHsErrLogBytes          = 16 * 1024
	maxDiagnosticLogLines     = 200
	maxDiagnosticLogBytes     = 24 * 1024
	maxDiagnosticModEntries   = 300
)

func collectDiagnostics(worldDir string, consoleLines []string, exitCode *int, signal string, oomKilled bool) *DiagnosticsPayload {
	payload := &DiagnosticsPayload{
		CapturedAt: time.Now().UTC().Format(time.RFC3339),
		Signal:     strings.TrimSpace(signal),
		OOMKilled:  oomKilled,
	}
	if exitCode != nil {
		c := *exitCode
		payload.ExitCode = &c
		if c == 137 {
			payload.OOMKilled = true
		}
	}
	if strings.EqualFold(payload.Signal, "killed") || strings.EqualFold(payload.Signal, "SIGKILL") {
		payload.OOMKilled = true
	}

	if worldDir != "" {
		payload.CrashReports = readRecentCrashReports(filepath.Join(worldDir, "crash-reports"), maxDiagnosticCrashReports, maxCrashReportBytes)
		payload.HsErrLog = readNewestHsErrLog(worldDir, maxHsErrLogBytes)
		if latestTail, ok := readBoundedLogTail(filepath.Join(worldDir, "logs", "latest.log"), maxDiagnosticLogLines, maxDiagnosticLogBytes); ok {
			payload.LatestLogTail = latestTail
		}
		if debugTail, ok := readBoundedLogTail(filepath.Join(worldDir, "logs", "debug.log"), maxDiagnosticLogLines, maxDiagnosticLogBytes); ok {
			payload.DebugLogTail = debugTail
		}
		payload.Mods = listModJars(filepath.Join(worldDir, "mods"), maxDiagnosticModEntries)
	}

	if len(payload.LatestLogTail) == 0 && len(consoleLines) > 0 {
		payload.LatestLogTail = boundLogLines(consoleLines, maxDiagnosticLogLines, maxDiagnosticLogBytes)
	}

	if !payload.OOMKilled {
		if containsOOMLine(consoleLines) || containsOOMLine(payload.LatestLogTail) {
			payload.OOMKilled = true
		} else {
			for _, cr := range payload.CrashReports {
				if strings.Contains(cr.Content, "java.lang.OutOfMemoryError") {
					payload.OOMKilled = true
					break
				}
			}
		}
	}

	return payload
}

func containsOOMLine(lines []string) bool {
	for _, line := range lines {
		if strings.Contains(line, "java.lang.OutOfMemoryError") {
			return true
		}
	}
	return false
}

func readBoundedDiagnosticFile(path, name string, maxBytes int) (DiagnosticFile, bool) {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return DiagnosticFile{}, false
	}
	f, err := os.Open(path)
	if err != nil {
		return DiagnosticFile{}, false
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)+1))
	if err != nil {
		return DiagnosticFile{}, false
	}
	truncated := false
	if len(data) > maxBytes {
		data = data[:maxBytes]
		truncated = true
	}
	return DiagnosticFile{
		Name:      name,
		SizeBytes: info.Size(),
		UpdatedAt: info.ModTime().UTC().Format(time.RFC3339),
		Content:   string(data),
		Truncated: truncated,
	}, true
}

func readRecentCrashReports(dir string, maxFiles, maxBytes int) []DiagnosticFile {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	type candidate struct {
		name    string
		path    string
		modTime time.Time
	}
	var candidates []candidate
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".txt") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		candidates = append(candidates, candidate{
			name:    entry.Name(),
			path:    filepath.Join(dir, entry.Name()),
			modTime: info.ModTime(),
		})
	}
	sort.Slice(candidates, func(i, j int) bool {
		if !candidates[i].modTime.Equal(candidates[j].modTime) {
			return candidates[i].modTime.After(candidates[j].modTime)
		}
		return candidates[i].name > candidates[j].name
	})
	if len(candidates) > maxFiles {
		candidates = candidates[:maxFiles]
	}
	out := make([]DiagnosticFile, 0, len(candidates))
	for _, c := range candidates {
		if df, ok := readBoundedDiagnosticFile(c.path, c.name, maxBytes); ok {
			out = append(out, df)
		}
	}
	return out
}

func readNewestHsErrLog(worldDir string, maxBytes int) *DiagnosticFile {
	entries, err := os.ReadDir(worldDir)
	if err != nil {
		return nil
	}
	var bestPath, bestName string
	var bestMod time.Time
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, "hs_err_pid") || !strings.HasSuffix(name, ".log") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if bestPath == "" || info.ModTime().After(bestMod) || (info.ModTime().Equal(bestMod) && name > bestName) {
			bestPath = filepath.Join(worldDir, name)
			bestName = name
			bestMod = info.ModTime()
		}
	}
	if bestPath == "" {
		return nil
	}
	df, ok := readBoundedDiagnosticFile(bestPath, bestName, maxBytes)
	if !ok {
		return nil
	}
	return &df
}

func readBoundedLogTail(path string, maxLines, maxBytes int) ([]string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return nil, false
	}
	// Read at most the tail window (2x maxBytes to allow line-boundary alignment).
	readWindow := int64(maxBytes * 2)
	if info.Size() > readWindow {
		if _, err := f.Seek(info.Size()-readWindow, io.SeekStart); err != nil {
			return nil, false
		}
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, false
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	rawLines := strings.Split(strings.TrimRight(text, "\n"), "\n")
	if info.Size() > readWindow && len(rawLines) > 1 {
		// Drop potentially partial first line from mid-file seek.
		rawLines = rawLines[1:]
	}
	if len(rawLines) == 1 && rawLines[0] == "" {
		return []string{}, true
	}
	return boundLogLines(rawLines, maxLines, maxBytes), true
}

func boundLogLines(lines []string, maxLines, maxBytes int) []string {
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	// Trim from oldest until total byte size fits within maxBytes.
	total := 0
	start := len(lines)
	for i := len(lines) - 1; i >= 0; i-- {
		lineBytes := len(lines[i]) + 1
		if total+lineBytes > maxBytes && start < len(lines) {
			break
		}
		total += lineBytes
		start = i
	}
	out := make([]string, len(lines)-start)
	copy(out, lines[start:])
	return out
}

func listModJars(modsDir string, maxEntries int) []string {
	entries, err := os.ReadDir(modsDir)
	if err != nil {
		return nil
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if strings.HasSuffix(strings.ToLower(entry.Name()), ".jar") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	if len(names) > maxEntries {
		names = names[:maxEntries]
	}
	return names
}

func (a *Agent) putSnapshot(ctx context.Context, grant SaveUploadGrant, archivePath string, archiveSize int64) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, grant.UploadURL, f)
	if err != nil {
		return errors.New("invalid upload grant")
	}
	putReq.ContentLength = archiveSize
	putReq.Header.Set("Content-Type", "application/gzip")
	for k, v := range grant.Headers {
		putReq.Header.Set(k, v)
	}
	if putReq.Header.Get("x-ms-blob-type") == "" && strings.Contains(grant.UploadURL, ".blob.core.windows.net") {
		putReq.Header.Set("x-ms-blob-type", "BlockBlob")
	}
	resp, err := a.getDownloadClient().Do(putReq)
	if err != nil {
		return errors.New("upload snapshot transport error")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode == 401 || resp.StatusCode == 403 {
			return errExpired
		}
		return fmt.Errorf("upload status %d", resp.StatusCode)
	}
	return nil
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
		if path == "/internal/dedicated-v1/snapshot/commit" && resp.StatusCode == http.StatusConflict {
			data, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			if bytes.Contains(data, []byte("snapshot_blob_verification_failed")) {
				return errBlobMissing
			}
		}
		return fmt.Errorf("%s status %d", path, resp.StatusCode)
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

func (a *Agent) getDownloadClient() *http.Client {
	if a.downloadClient != nil {
		return a.downloadClient
	}
	return a.httpClient
}

func (a *Agent) downloadVerified(ctx context.Context, url, dest string, expect HashExpect) error {
	if expect.matchesFile(dest) {
		return nil
	}
	var lastErr error
	const maxAttempts = 3
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		lastErr = a.downloadVerifiedOnce(ctx, url, dest, expect)
		if lastErr == nil {
			return nil
		}
		if attempt < maxAttempts && ctx.Err() == nil {
			log.Printf("[agent] download %s attempt %d/%d failed: %v; retrying...", filepath.Base(dest), attempt, maxAttempts, lastErr)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 2 * time.Second):
			}
		}
	}
	return lastErr
}

func (a *Agent) downloadVerifiedOnce(ctx context.Context, url, dest string, expect HashExpect) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return errors.New("download request failed")
	}
	req.Header.Set("User-Agent", "XMCL-Dedicated-Agent/1.0")
	if a.agentToken != "" && strings.HasPrefix(url, a.cfg.ControlPlaneURL) {
		req.Header.Set("Authorization", "Bearer "+a.agentToken)
	}
	resp, err := a.getDownloadClient().Do(req)
	if err != nil {
		return errors.New("download request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET status %d", resp.StatusCode)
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

var (
	playerJoinRe = regexp.MustCompile(`:\s+([A-Za-z0-9_]{1,32}) joined the game\s*$`)
	playerLeftRe = regexp.MustCompile(`:\s+([A-Za-z0-9_]{1,32}) left the game\s*$`)
)

func sanitizeCommandForConsole(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r == '\r' || r == '\n' || r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

func (a *Agent) getIdleAutoStopMinutes() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.idleAutoStopMinutes
}

func (a *Agent) shouldIdleAutoStop(now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.mcReady || a.idleAutoStopMinutes <= 0 {
		return false
	}
	if len(a.onlinePlayers) > 0 {
		return false
	}
	if a.idleSince.IsZero() {
		a.idleSince = now
		return false
	}
	return now.Sub(a.idleSince) >= time.Duration(a.idleAutoStopMinutes)*time.Minute
}

func (a *Agent) processConsoleLine(line string, now time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.consoleLines = append(a.consoleLines, line)
	if len(a.consoleLines) > 200 {
		a.consoleLines = a.consoleLines[len(a.consoleLines)-200:]
	}
	a.unsentConsoleLines = append(a.unsentConsoleLines, line)
	if len(a.unsentConsoleLines) > 120 {
		a.unsentConsoleLines = a.unsentConsoleLines[len(a.unsentConsoleLines)-120:]
	}
	if strings.Contains(line, ")! For help, type") {
		a.mcReady = true
	}
	if a.saveConfirmed != nil && !now.Before(a.flushAfter) {
		// Vanilla [Server thread/INFO]: and Paper [HH:mm:ss INFO]: share the same messages.
		line = strings.TrimSpace(line)
		if strings.HasSuffix(line, ": Saving the game (this may take a moment!)") {
			a.flushStarted = true
		}
		if a.flushStarted && strings.HasSuffix(line, ": Saved the game") {
			select {
			case a.saveConfirmed <- struct{}{}:
			default:
			}
		}
	}
	if a.onlinePlayers == nil {
		a.onlinePlayers = make(map[string]struct{})
	}
	if m := playerJoinRe.FindStringSubmatch(line); len(m) == 2 {
		a.onlinePlayers[m[1]] = struct{}{}
		a.idleSince = time.Time{}
	} else if m := playerLeftRe.FindStringSubmatch(line); len(m) == 2 {
		delete(a.onlinePlayers, m[1])
		if len(a.onlinePlayers) == 0 {
			a.idleSince = now
		}
	} else if strings.Contains(line, "Stopping the server") {
		clear(a.onlinePlayers)
		a.idleSince = now
	}
}

func mergeServerProperties(existing string, managed map[string]string, defaults map[string]string) string {
	lines := strings.Split(strings.ReplaceAll(existing, "\r\n", "\n"), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	seen := make(map[string]bool)
	out := make([]string, 0, len(lines)+len(managed)+len(defaults))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			out = append(out, line)
			continue
		}
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			out = append(out, line)
			continue
		}
		key := strings.TrimSpace(line[:idx])
		if val, ok := managed[key]; ok {
			out = append(out, key+"="+val)
			seen[key] = true
			continue
		}
		seen[key] = true
		out = append(out, line)
	}
	// Append any managed keys not already present
	managedKeys := make([]string, 0, len(managed))
	for k := range managed {
		if !seen[k] {
			managedKeys = append(managedKeys, k)
		}
	}
	sort.Strings(managedKeys)
	for _, k := range managedKeys {
		out = append(out, k+"="+managed[k])
		seen[k] = true
	}
	// Append defaults only if not already present
	defaultKeys := make([]string, 0, len(defaults))
	for k := range defaults {
		if !seen[k] {
			defaultKeys = append(defaultKeys, k)
		}
	}
	sort.Strings(defaultKeys)
	for _, k := range defaultKeys {
		out = append(out, k+"="+defaults[k])
	}
	return strings.Join(out, "\n") + "\n"
}

func (a *Agent) prepareMinecraftFiles(pack *ModpackSpec, settings *ServerSettings) error {
	if err := os.WriteFile(filepath.Join(a.worldDir, "eula.txt"), []byte("eula=true\n"), 0o644); err != nil {
		return err
	}
	propsPath := filepath.Join(a.worldDir, "server.properties")
	existingBytes, _ := os.ReadFile(propsPath)

	managed := map[string]string{
		"server-port": fmt.Sprintf("%d", a.cfg.ServerPort),
		"enable-rcon": "false",
	}
	defaults := map[string]string{
		"online-mode":         "true",
		"motd":                "XMCL Dedicated Server",
		"max-players":         "10",
		"view-distance":       "10",
		"simulation-distance": "8",
		"spawn-protection":    "0",
	}

	if pack != nil {
		if pack.OnlineMode != nil {
			managed["online-mode"] = fmt.Sprintf("%t", *pack.OnlineMode)
		}
		if pack.Motd != "" {
			managed["motd"] = pack.Motd
		}
		if pack.MaxPlayers > 0 {
			managed["max-players"] = fmt.Sprintf("%d", pack.MaxPlayers)
		}
		if pack.ViewDistance > 0 {
			managed["view-distance"] = fmt.Sprintf("%d", pack.ViewDistance)
		}
	}
	if settings != nil {
		if settings.OnlineMode != nil {
			managed["online-mode"] = fmt.Sprintf("%t", *settings.OnlineMode)
		}
		if settings.Motd != "" {
			managed["motd"] = settings.Motd
		}
		if settings.MaxPlayers > 0 {
			managed["max-players"] = fmt.Sprintf("%d", settings.MaxPlayers)
		}
		if settings.ViewDistance > 0 {
			managed["view-distance"] = fmt.Sprintf("%d", settings.ViewDistance)
		}
		if settings.Difficulty != "" {
			managed["difficulty"] = settings.Difficulty
		}
		if settings.Gamemode != "" {
			managed["gamemode"] = settings.Gamemode
		}
		if settings.Pvp != nil {
			managed["pvp"] = fmt.Sprintf("%t", *settings.Pvp)
		}
		if settings.WhitelistEnabled != nil {
			managed["white-list"] = fmt.Sprintf("%t", *settings.WhitelistEnabled)
		}
	}

	merged := mergeServerProperties(string(existingBytes), managed, defaults)
	return os.WriteFile(propsPath, []byte(merged), 0o644)
}

// Never let an oversized line stop drainage or parse its tail as a save ACK.
type consoleSink struct {
	agent              *Agent
	line               []byte
	skipping           bool
	mirror             chan string
	oversized, dropped int
}

func (s *consoleSink) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 {
		part, rest, end := bytes.Cut(p, []byte{'\n'})
		if !s.skipping {
			if len(s.line)+len(part) >= 1<<20 {
				s.skipping = true
				s.oversized++
				s.line = nil
			} else {
				s.line = append(s.line, part...)
			}
		}
		if end {
			if !s.skipping {
				s.emit()
			}
			s.skipping = false
		}
		p = rest
	}
	return n, nil
}

func (s *consoleSink) emit() {
	line := strings.TrimSuffix(string(s.line), "\r")
	s.line = s.line[:0]
	s.agent.processConsoleLine(line, time.Now())
	// Local logging is best effort; console state and ACKs are not.
	select {
	case s.mirror <- line:
	default:
		s.dropped++
	}
}

func (a *Agent) startMinecraft(spec LaunchSpec) error {
	log.Printf("[agent] starting minecraft: %s %s", spec.Command, strings.Join(spec.Args, " "))
	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = a.worldDir
	if tmpDir, err := a.jvmTmpDir(); err == nil && tmpDir != "" {
		cmd.Env = append(os.Environ(), "TMPDIR="+tmpDir)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	// os/exec serializes writes to this shared sink and reaps the JVM
	// independently of pipe EOF. Bound inherited descriptors after exit.
	sink := &consoleSink{agent: a, mirror: make(chan string, 64)}
	cmd.Stdout, cmd.Stderr = sink, sink
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		return err
	}
	a.mu.Lock()
	a.exited = make(chan struct{})
	a.cmd = cmd
	a.stdin = stdin
	a.mu.Unlock()

	go func() {
		for line := range sink.mirror {
			log.Printf("[mc] %s", line)
		}
		log.Printf("[agent] console oversized=%d mirror_dropped=%d", sink.oversized, sink.dropped)
	}()
	go func() {
		err := cmd.Wait()
		if len(sink.line) > 0 && err == nil {
			sink.emit()
		}
		close(sink.mirror)
		exitCode, exitSignal, oomKilled := extractExitStatus(err)
		a.mu.Lock()
		a.mcExited = true
		a.mcExitCode = exitCode
		a.mcExitSignal = exitSignal
		oomKilled = oomKilled && !a.agentKilled
		a.mcOOMKilled = oomKilled
		if err != nil {
			a.mcExitErr = err.Error()
		}
		close(a.exited)
		a.mu.Unlock()
		log.Printf("[agent] minecraft process exited (err=%v, exitCode=%v, signal=%s, oom=%v)", err, exitCode, exitSignal, oomKilled)
	}()
	return nil
}

func extractExitStatus(err error) (*int, string, bool) {
	if err == nil {
		code := 0
		return &code, "", false
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return nil, "", false
	}
	if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
		if ws.Signaled() {
			sig := ws.Signal()
			code := 128 + int(sig)
			return &code, sig.String(), sig == syscall.SIGKILL
		}
		code := ws.ExitStatus()
		return &code, "", code == 137
	}
	code := exitErr.ExitCode()
	return &code, "", code == 137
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

func (a *Agent) sendBounded(ctx context.Context, cmd string) bool {
	done := make(chan bool, 1)
	go func() { done <- a.sendConsole(cmd) }()
	select {
	case ok := <-done:
		return ok
	case <-ctx.Done():
	case <-a.exited:
	case <-time.After(3 * time.Second):
	}
	return false
}
func (a *Agent) sendConsole(cmd string) bool {
	a.mu.Lock()
	in := a.stdin
	a.mu.Unlock()
	if in != nil {
		_, err := io.WriteString(in, cmd+"\n")
		return err == nil
	}
	return false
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
	return archive(context.Background(), srcDir, outPath, excludeRuntime)
}
func archive(ctx context.Context, srcDir, outPath string, excludeRuntime bool) (string, int64, error) {
	f, err := os.Create(outPath)
	if err != nil {
		return "", 0, err
	}
	h := sha256.New()
	mw := io.MultiWriter(contextWriter{ctx, f}, h)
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
		if err := ctx.Err(); err != nil {
			return err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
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
