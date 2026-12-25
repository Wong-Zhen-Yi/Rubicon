// Rubicon for Windows: a tray app and control window that runs the Node.js server in the background.
// Built by build.ps1 with the C# compiler that ships with Windows (.NET Framework 4.x, C# 5), so nothing extra
// needs installing. Keep to C# 5 syntax: no string interpolation, ?., nameof or expression-bodied members.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Rubicon")]
[assembly: AssemblyProduct("Rubicon")]
[assembly: AssemblyDescription("Runs the Rubicon media server from the Windows tray.")]
[assembly: AssemblyCompany("Rubicon")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

namespace Rubicon
{
    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static int Main(string[] args)
        {
            bool background = false;
            foreach (string arg in args)
            {
                switch (arg.ToLowerInvariant())
                {
                    case "--background": background = true; break;
                    case "--enable-startup": Startup.SetEnabled(true); return 0;
                    case "--disable-startup": Startup.SetEnabled(false); return 0;
                }
            }

            bool firstInstance;
            using (var mutex = new Mutex(true, @"Local\Rubicon.Tray", out firstInstance))
            using (var showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Rubicon.Show"))
            // tray\build.ps1 sets this to close the running copy cleanly before it replaces Rubicon.exe.
            using (var exitSignal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Rubicon.Exit"))
            {
                if (!firstInstance)
                {
                    // Already running: open its desktop client instead of starting a second server.
                    if (!background) showSignal.Set();
                    return 0;
                }

                SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                string appDir = AppPaths.FindAppDir();
                if (appDir == null)
                {
                    MessageBox.Show("Couldn't find src\\main.ts next to " + Application.ExecutablePath +
                        ". Keep Rubicon.exe in the Rubicon folder.",
                        "Rubicon", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                Startup.RefreshPath();
                Application.Run(new TrayApp(appDir, background, showSignal, exitSignal));
                GC.KeepAlive(mutex);
            }
            return 0;
        }
    }

    enum ServerState { Stopped, Starting, Running, Stopping }

    /// <summary>Owns the tray icon, the window and the server process, and keeps them in step.</summary>
    sealed class TrayApp : ApplicationContext
    {
        static readonly Regex AddressLine = new Regex(@"^\s*Open (https?://\S+)\s*$");

        readonly string appDir;
        readonly string dataDir;
        readonly string logPath;
        readonly LogFile logFile;
        readonly Icon iconRunning;
        readonly Icon iconStopped;
        readonly MainForm form;
        readonly NotifyIcon tray;
        readonly ServerProcess server = new ServerProcess();
        readonly List<string> addresses = new List<string>();
        readonly SessionEndingEventHandler onSessionEnding;

        ToolStripMenuItem miOpenApp, miPair, miStartStop, miRestart, miStartup;
        PairForm pairForm;
        ServerState state = ServerState.Stopped;
        string nodeVersion = "";
        string lastError;
        Process appWindow;
        bool ffmpegMissing, exiting, shutDown, restartPending, toldAboutTray, openAppWhenReady;

        public TrayApp(string appDir, bool background, WaitHandle showSignal, WaitHandle exitSignal)
        {
            this.appDir = appDir;
            dataDir = AppPaths.DataDir(appDir);
            logPath = Path.Combine(dataDir, "server.log");
            logFile = new LogFile(logPath);
            iconRunning = TrayIcon(true);
            iconStopped = TrayIcon(false);

            form = new MainForm(AppIcon(), IconArt.Render(128, true));
            IntPtr forceHandle = form.Handle; // BeginInvoke needs a handle even while the window is hidden.
            form.OpenAppClicked += OpenApp;
            form.PairClicked += OpenPairing;
            form.StartStopClicked += ToggleServer;
            form.RestartClicked += RestartServer;
            form.DataFolderClicked += OpenDataFolder;
            form.LogFileClicked += OpenLogFile;
            form.StartupToggled += SetStartup;
            form.FormClosing += OnFormClosing;
            form.SetStartup(Startup.IsEnabled());
            form.SetAddresses(addresses);

            tray = new NotifyIcon();
            tray.Icon = iconStopped;
            tray.Text = "Rubicon";
            tray.ContextMenuStrip = BuildMenu();
            tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenFromLauncher(); };
            tray.Visible = true;

            server.Output += delegate(string line, bool isError) { Post(delegate { OnServerLine(line, isError); }); };
            server.Exited += delegate(int code) { Post(delegate { OnServerExited(code); }); };
            ThreadPool.RegisterWaitForSingleObject(showSignal, delegate { Post(OpenFromLauncher); }, null, -1, false);
            ThreadPool.RegisterWaitForSingleObject(exitSignal, delegate { Post(ExitApp); }, null, -1, true);
            onSessionEnding = delegate { server.StopAndWait(4000); };
            SystemEvents.SessionEnding += onSessionEnding;

            if (background) StartServer();
            else OpenFromLauncher();
        }

        ContextMenuStrip BuildMenu()
        {
            var menu = new ContextMenuStrip();
            miOpenApp = new ToolStripMenuItem("Open Rubicon", null, delegate { OpenFromLauncher(); });
            miOpenApp.Font = new Font(menu.Font, FontStyle.Bold);
            miPair = new ToolStripMenuItem("Pair a device…", null, delegate { OpenPairing(); });
            var miShow = new ToolStripMenuItem("Server controls", null, delegate { ShowWindow(); });
            miStartStop = new ToolStripMenuItem("Stop server", null, delegate { ToggleServer(); });
            miRestart = new ToolStripMenuItem("Restart server", null, delegate { RestartServer(); });
            miStartup = new ToolStripMenuItem("Start with Windows", null, delegate { SetStartup(!miStartup.Checked); });
            var miExit = new ToolStripMenuItem("Exit", null, delegate { ExitApp(); });
            menu.Items.AddRange(new ToolStripItem[] {
                miOpenApp, miPair, miShow, new ToolStripSeparator(),
                miStartStop, miRestart, new ToolStripSeparator(),
                miStartup, new ToolStripSeparator(),
                miExit,
            });
            // The user may have switched it off in Task Manager since we last looked.
            menu.Opening += delegate { miStartup.Checked = Startup.IsEnabled(); };
            return menu;
        }

        void Post(MethodInvoker action)
        {
            if (shutDown || form.IsDisposed) return;
            try { form.BeginInvoke(action); }
            catch (InvalidOperationException) { }
        }

        // ---- Server lifecycle ----

        void StartServer()
        {
            if (state != ServerState.Stopped) return;
            addresses.Clear();
            form.SetAddresses(addresses);
            lastError = null;
            ffmpegMissing = false;

            string version, problem;
            string node = NodeFinder.Find(out version, out problem);
            if (node == null)
            {
                Log(problem);
                string detail = problem + " Install Node.js from https://nodejs.org, then open Rubicon again.";
                SetState(ServerState.Stopped, detail, true);
                ReportServerFailure("Node.js not found", detail);
                return;
            }
            nodeVersion = version;
            Log("Starting the server with Node.js " + version + " (" + node + ")");
            try
            {
                server.Start(node, appDir, dataDir);
            }
            catch (Exception ex)
            {
                string detail = "Could not start Node.js: " + ex.Message;
                Log(detail);
                SetState(ServerState.Stopped, detail, true);
                ReportServerFailure("Couldn't start Rubicon", detail);
                return;
            }
            SetState(ServerState.Starting, "Node.js " + version, false);
        }

        void StopServer()
        {
            if (state != ServerState.Starting && state != ServerState.Running) return;
            Log("Stopping the server…");
            SetState(ServerState.Stopping, "", false);
            server.Stop();
        }

        void ToggleServer()
        {
            if (state == ServerState.Stopped) StartServer();
            else
            {
                openAppWhenReady = false;
                StopServer();
            }
        }

        void RestartServer()
        {
            if (state == ServerState.Stopped) { StartServer(); return; }
            if (state == ServerState.Stopping) return;
            restartPending = true;
            StopServer();
        }

        void OnServerLine(string line, bool isError)
        {
            Log(line);
            if (isError && line.Trim().Length > 0 && !line.StartsWith("    at ")) lastError = line.Trim();
            if (line.Contains("WARNING: ffmpeg/ffprobe not found")) ffmpegMissing = true;

            Match m = AddressLine.Match(line);
            if (m.Success)
            {
                addresses.Add(m.Groups[1].Value);
                form.SetAddresses(addresses);
            }
            if (state == ServerState.Starting && line.StartsWith("Rubicon is running"))
            {
                SetState(ServerState.Running, RunningDetail(), ffmpegMissing);
            }
            else if (state == ServerState.Running && ffmpegMissing)
            {
                SetState(ServerState.Running, RunningDetail(), true);
            }
            if (openAppWhenReady && state == ServerState.Running && addresses.Count > 0) OpenApp();
        }

        string RunningDetail()
        {
            if (ffmpegMissing)
                return "ffmpeg wasn't found, so only files your browser can play directly will work. See the log below.";
            return "Node.js " + nodeVersion;
        }

        void OnServerExited(int code)
        {
            bool expected = state == ServerState.Stopping;
            addresses.Clear();
            form.SetAddresses(addresses);
            Log(expected ? "Server stopped." : "Server stopped unexpectedly (exit code " + code + ").");

            if (exiting) { Shutdown(); return; }
            if (expected)
            {
                SetState(ServerState.Stopped, "", false);
                if (restartPending || openAppWhenReady) { restartPending = false; StartServer(); }
                return;
            }
            restartPending = false;
            string why = lastError ?? ("Exit code " + code + ".");
            SetState(ServerState.Stopped, why, true);
            ReportServerFailure("Rubicon stopped", why);
        }

        void ReportServerFailure(string title, string detail)
        {
            if (openAppWhenReady)
            {
                openAppWhenReady = false;
                MessageBox.Show(detail, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            else Notify(title, detail, ToolTipIcon.Warning);
        }

        void SetState(ServerState next, string detail, bool isError)
        {
            state = next;
            tray.Icon = next == ServerState.Running ? iconRunning : iconStopped;
            tray.Text = "Rubicon: " + Rubicon.MainForm.StateName(next);
            miStartStop.Text = next == ServerState.Stopped ? "Start server" : "Stop server";
            miStartStop.Enabled = next != ServerState.Stopping;
            miRestart.Enabled = next != ServerState.Stopping;
            miOpenApp.Enabled = next == ServerState.Running;
            miPair.Enabled = next == ServerState.Running;
            if (next != ServerState.Running && pairForm != null) pairForm.Close();
            form.SetStatus(next, detail, isError);
        }

        void Log(string line)
        {
            logFile.Write(line);
            form.AppendLog(line);
        }

        // ---- Actions ----

        void ShowWindow()
        {
            form.SetStartup(Startup.IsEnabled());
            if (!form.Visible) form.Show();
            if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
            form.Activate();
            form.BringToFront();
        }

        void OpenFromLauncher()
        {
            openAppWhenReady = true;
            if (state == ServerState.Stopped) StartServer();
            if (state == ServerState.Running) OpenApp();
        }

        /// <summary>Open Rubicon in its own Electron window.</summary>
        void OpenApp()
        {
            openAppWhenReady = addresses.Count == 0;
            if (openAppWhenReady) return;
            // Localhost as IPv4: the server listens on 0.0.0.0, not ::1.
            string url = addresses[0].Replace("://localhost", "://127.0.0.1");

            string desktopDir = Path.Combine(appDir, "desktop");
            string electron = Path.Combine(desktopDir, "node_modules", "electron", "dist", "electron.exe");
            if (!File.Exists(electron))
            {
                ShowDesktopError("Electron is missing. Run tray\\build.cmd to install it, then open Rubicon again.");
                return;
            }
            var p = new Process();
            try
            {
                var psi = new ProcessStartInfo(electron, "\"" + desktopDir + "\" " + url + " --notify-launcher");
                psi.UseShellExecute = false;
                psi.WorkingDirectory = desktopDir;
                psi.RedirectStandardOutput = true;
                psi.EnvironmentVariables["RUBICON_DATA_DIR"] = dataDir;
                psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
                p.StartInfo = psi;
                if (!p.Start()) throw new InvalidOperationException("Electron did not start.");
                // A second launch just hands its address to the window already open and quits; keep the first.
                if (appWindow == null || HasExited(appWindow)) appWindow = p;
                WatchDesktopStart(p);
            }
            catch (Exception ex)
            {
                p.Dispose();
                ShowDesktopError(ex.Message);
            }
        }

        async void WatchDesktopStart(Process p)
        {
            try
            {
                Task<bool> ready = ReadDesktopReady(p.StandardOutput);
                Task completed = await Task.WhenAny(ready, Task.Delay(15000));
                if (exiting) { p.Dispose(); return; }
                if (completed != ready)
                {
                    if (!HasExited(p)) p.Kill();
                    throw new InvalidOperationException("The Electron window did not open in time.");
                }
                if (!await ready) throw new InvalidOperationException("Electron exited before opening a window.");
                p.Exited += delegate { Post(delegate { OnDesktopExited(p); }); };
                p.EnableRaisingEvents = true;
            }
            catch (Exception ex)
            {
                if (appWindow == p) appWindow = null;
                p.Dispose();
                if (!exiting) ShowDesktopError(ex.Message);
            }
        }

        static async Task<bool> ReadDesktopReady(StreamReader output)
        {
            string line;
            while ((line = await output.ReadLineAsync().ConfigureAwait(false)) != null)
                if (line == "Rubicon desktop ready") return true;
            return false;
        }

        void OnDesktopExited(Process p)
        {
            if (exiting) { p.Dispose(); return; }
            int code = p.ExitCode;
            if (appWindow == p) appWindow = null;
            p.Dispose();
            if (code != 0) ShowDesktopError("Electron exited with code " + code + ".");
        }

        void ShowDesktopError(string detail)
        {
            Log("Couldn't open Rubicon's window. " + detail);
            MessageBox.Show(detail, "Couldn't open Rubicon", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        static bool HasExited(Process p)
        {
            try { return p.HasExited; }
            catch (Exception) { return true; }
        }

        /// <summary>Exit closes the window too, since there's no server left for it to show.</summary>
        void CloseAppWindow()
        {
            if (appWindow == null) return;
            try { if (!appWindow.HasExited && !appWindow.CloseMainWindow()) appWindow.Kill(); }
            catch (Exception) { }
            appWindow.Dispose();
            appWindow = null;
        }

        void OpenPairing()
        {
            if (state != ServerState.Running) return;
            if (pairForm != null)
            {
                if (pairForm.WindowState == FormWindowState.Minimized) pairForm.WindowState = FormWindowState.Normal;
                pairForm.Activate();
                return;
            }
            // Use the address the server printed, with localhost spelled as IPv4: it listens on 0.0.0.0, not ::1.
            string baseUrl = addresses.Count > 0 ? addresses[0] : "http://localhost:" + AppPaths.ConfiguredPort(dataDir);
            baseUrl = baseUrl.Replace("://localhost", "://127.0.0.1");
            pairForm = new PairForm(baseUrl, server.ControlToken, AppIcon());
            pairForm.FormClosed += delegate { pairForm = null; };
            pairForm.Show();
        }

        void OpenDataFolder()
        {
            Directory.CreateDirectory(dataDir);
            Shell(dataDir);
        }

        void OpenLogFile()
        {
            if (File.Exists(logPath)) Shell(logPath);
        }

        void SetStartup(bool enabled)
        {
            try
            {
                Startup.SetEnabled(enabled);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Couldn't change the startup setting: " + ex.Message, "Rubicon",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            bool now = Startup.IsEnabled();
            form.SetStartup(now);
            miStartup.Checked = now;
        }

        void Notify(string title, string text, ToolTipIcon icon)
        {
            if (string.IsNullOrEmpty(text)) text = title;
            tray.ShowBalloonTip(5000, title, text.Length > 250 ? text.Substring(0, 250) + "…" : text, icon);
        }

        static void Shell(string target)
        {
            try { Process.Start(target); }
            catch (Exception ex)
            {
                MessageBox.Show("Couldn't open " + target + ": " + ex.Message, "Rubicon",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        // ---- Closing and exiting ----

        void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (exiting || e.CloseReason != CloseReason.UserClosing) return;
            // The close button hides the window; the server keeps running in the tray.
            e.Cancel = true;
            form.Hide();
            if (!toldAboutTray)
            {
                toldAboutTray = true;
                Notify("Still running in the tray",
                    "Rubicon keeps serving in the background. Right-click the tray icon to stop it or exit.",
                    ToolTipIcon.Info);
            }
        }

        void ExitApp()
        {
            if (exiting) return;
            exiting = true;
            form.Hide();
            if (state == ServerState.Stopped) { Shutdown(); return; }
            StopServer();
            // ServerProcess kills the server after 8 seconds; this is a last resort if the exit never arrives.
            var fallback = new System.Windows.Forms.Timer();
            fallback.Interval = 12000;
            fallback.Tick += delegate { fallback.Stop(); Shutdown(); };
            fallback.Start();
        }

        void Shutdown()
        {
            if (shutDown) return;
            shutDown = true;
            SystemEvents.SessionEnding -= onSessionEnding;
            CloseAppWindow();
            tray.Visible = false;
            tray.Dispose();
            server.Dispose();
            logFile.Dispose();
            form.Close();
            form.Dispose();
            ExitThread();
        }

        // ---- Icons ----

        static Icon TrayIcon(bool active)
        {
            Size size = SystemInformation.SmallIconSize;
            using (Bitmap bmp = IconArt.Render(size.Width, active))
                return Icon.FromHandle(bmp.GetHicon()); // Two icons for the app's lifetime; the handles are never freed.
        }

        static Icon AppIcon()
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Rubicon.icon.ico"))
                    if (s != null) return new Icon(s);
            }
            catch (Exception) { }
            return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
    }

    /// <summary>Runs `node src/main.ts` hidden, streams its output, and makes sure it and its ffmpeg children die with it.</summary>
    sealed class ServerProcess : IDisposable
    {
        readonly JobObject job = new JobObject();
        readonly object gate = new object();
        Process proc;

        /// <summary>Secret for the server's /api/control routes. New for every start; only this app knows it.</summary>
        public string ControlToken { get; private set; }

        public event Action<string, bool> Output;
        public event Action<int> Exited;

        public void Start(string node, string appDir, string dataDir)
        {
            var psi = new ProcessStartInfo(node, "src\\main.ts");
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = new UTF8Encoding(false);
            psi.StandardErrorEncoding = new UTF8Encoding(false);
            psi.EnvironmentVariables["PATH"] = EnvPath.Fresh();
            psi.EnvironmentVariables["RUBICON_DATA_DIR"] = dataDir;
            psi.EnvironmentVariables["RUBICON_SHUTDOWN_ON_STDIN_CLOSE"] = "1";
            ControlToken = NewToken();
            psi.EnvironmentVariables["RUBICON_CONTROL_TOKEN"] = ControlToken;

            var p = new Process();
            p.StartInfo = psi;
            p.EnableRaisingEvents = true;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Raise(e.Data, false); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Raise(e.Data, true); };
            p.Exited += delegate { OnExit(p); };
            lock (gate) proc = p;
            try
            {
                p.Start();
            }
            catch
            {
                lock (gate) proc = null;
                p.Dispose();
                throw;
            }
            job.Assign(p);
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
        }

        static string NewToken()
        {
            var bytes = new byte[32];
            using (var rng = new System.Security.Cryptography.RNGCryptoServiceProvider()) rng.GetBytes(bytes);
            return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }

        void Raise(string line, bool isError)
        {
            Action<string, bool> h = Output;
            if (h != null) h(line, isError);
        }

        void OnExit(Process p)
        {
            int code = -1;
            try
            {
                p.WaitForExit(); // Flushes the remaining redirected output first.
                code = p.ExitCode;
            }
            catch (Exception) { }
            lock (gate) { if (proc == p) proc = null; }
            p.Dispose();
            job.Terminate(); // Anything the server left behind, such as a stray ffprobe.
            Action<int> h = Exited;
            if (h != null) h(code);
        }

        /// <summary>Asks the server to shut down cleanly; kills it if it hasn't gone after 8 seconds.</summary>
        public void Stop()
        {
            Process p = Current();
            if (p == null) return;
            RequestExit(p);
            ThreadPool.QueueUserWorkItem(delegate
            {
                if (!WaitQuietly(p, 8000)) job.Terminate();
            });
        }

        public void StopAndWait(int ms)
        {
            Process p = Current();
            if (p == null) return;
            RequestExit(p);
            if (!WaitQuietly(p, ms)) job.Terminate();
        }

        Process Current()
        {
            lock (gate) return proc;
        }

        static void RequestExit(Process p)
        {
            try { p.StandardInput.Close(); }
            catch (Exception) { }
        }

        static bool WaitQuietly(Process p, int ms)
        {
            try { return p.WaitForExit(ms); }
            catch (Exception) { return true; } // Already exited and disposed.
        }

        public void Dispose()
        {
            job.Dispose(); // Closing the job kills every process still in it.
        }
    }

    /// <summary>A Windows job that kills its processes when it is closed, including when this app crashes.</summary>
    sealed class JobObject : IDisposable
    {
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IoCounters
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits
        {
            public BasicLimits Basic;
            public IoCounters Io;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MemoryStatus
        {
            public uint Length, MemoryLoad;
            public ulong TotalPhysical, AvailablePhysical, TotalPageFile, AvailablePageFile;
            public ulong TotalVirtual, AvailableVirtual, AvailableExtendedVirtual;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

        const int JobObjectExtendedLimitInformation = 9;
        const uint KillOnJobClose = 0x2000, JobMemory = 0x200, ActiveProcess = 0x8;
        /// <summary>The server with all its ffmpeg, browser and Blender processes; far more than it ever needs.</summary>
        const uint MaxProcesses = 100;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr handle);

        IntPtr handle;

        public JobObject()
        {
            handle = CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) return;
            var info = new ExtendedLimits();
            info.Basic.LimitFlags = KillOnJobClose | ActiveProcess;
            info.Basic.ActiveProcessLimit = MaxProcesses;
            // Together they may use half of the computer's memory, so that they can never freeze it.
            var memory = new MemoryStatus();
            memory.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
            if (GlobalMemoryStatusEx(ref memory))
            {
                info.Basic.LimitFlags |= JobMemory;
                info.JobMemoryLimit = (UIntPtr)Math.Max(4UL << 30, memory.TotalPhysical / 2);
            }
            SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(ExtendedLimits)));
        }

        public void Assign(Process p)
        {
            if (handle != IntPtr.Zero) AssignProcessToJobObject(handle, p.Handle);
        }

        public void Terminate()
        {
            if (handle != IntPtr.Zero) TerminateJobObject(handle, 1);
        }

        public void Dispose()
        {
            if (handle == IntPtr.Zero) return;
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }
    }

    /// <summary>The "Start with Windows" entry that Task Manager lists under Startup apps.</summary>
    static class Startup
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        // Task Manager records its enable/disable toggle here; an odd first byte means disabled.
        const string ApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
        const string ValueName = "Rubicon";

        static string Command
        {
            get { return "\"" + Application.ExecutablePath + "\" --background"; }
        }

        public static bool IsEnabled()
        {
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunKey))
            {
                if (run == null || run.GetValue(ValueName) == null) return false;
            }
            using (RegistryKey approved = Registry.CurrentUser.OpenSubKey(ApprovedKey))
            {
                byte[] flags = approved == null ? null : approved.GetValue(ValueName) as byte[];
                return flags == null || flags.Length == 0 || (flags[0] & 1) == 0;
            }
        }

        public static void SetEnabled(bool enabled)
        {
            using (RegistryKey run = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (enabled) run.SetValue(ValueName, Command);
                else run.DeleteValue(ValueName, false);
            }
            // Clear any "disabled" mark Task Manager left, so our checkbox and Task Manager agree.
            using (RegistryKey approved = Registry.CurrentUser.OpenSubKey(ApprovedKey, true))
            {
                if (approved != null) approved.DeleteValue(ValueName, false);
            }
        }

        /// <summary>If the folder moved, point the existing startup entry at this copy of the exe.</summary>
        public static void RefreshPath()
        {
            AdoptLegacyEntry();
            try
            {
                using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (run == null) return;
                    string current = run.GetValue(ValueName) as string;
                    if (current != null && current != Command) run.SetValue(ValueName, Command);
                }
            }
            catch (Exception) { }
        }

        /// <summary>Replace the entry left by Open Video Stream (the old name), keeping its on/off state.</summary>
        static void AdoptLegacyEntry()
        {
            const string LegacyName = "Open Video Stream";
            try
            {
                bool wasDisabled = false;
                using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (run == null || run.GetValue(LegacyName) == null) return;
                    run.DeleteValue(LegacyName, false);
                }
                using (RegistryKey approved = Registry.CurrentUser.OpenSubKey(ApprovedKey, true))
                {
                    if (approved != null)
                    {
                        byte[] flags = approved.GetValue(LegacyName) as byte[];
                        wasDisabled = flags != null && flags.Length > 0 && (flags[0] & 1) != 0;
                        approved.DeleteValue(LegacyName, false);
                    }
                }
                if (!wasDisabled && !IsEnabled()) SetEnabled(true);
            }
            catch (Exception) { }
        }
    }

    static class AppPaths
    {
        /// <summary>The project folder: the one holding src\main.ts, at or above the exe.</summary>
        public static string FindAppDir()
        {
            string dir = Path.GetDirectoryName(Application.ExecutablePath);
            for (int i = 0; i < 3 && dir != null; i++)
            {
                if (File.Exists(Path.Combine(dir, "src", "main.ts"))) return dir;
                dir = Path.GetDirectoryName(dir);
            }
            return null;
        }

        /// <summary>Same rule as defaultDataDir() in src/config.ts.</summary>
        public static string DataDir(string appDir)
        {
            string env = Environment.GetEnvironmentVariable("RUBICON_DATA_DIR");
            if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(Path.Combine(appDir, env));
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string dir = Path.Combine(appData, "Rubicon");
            string legacy = Path.Combine(appData, "OpenVideoStream");
            // Same as adoptLegacyDataDir(): carry over data from when the app was Open Video Stream.
            if (Directory.Exists(dir) || !Directory.Exists(legacy)) return dir;
            try
            {
                Directory.Move(legacy, dir);
                return dir;
            }
            catch (Exception) { return legacy; }
        }

        public static int ConfiguredPort(string dataDir)
        {
            int port;
            if (int.TryParse(Environment.GetEnvironmentVariable("RUBICON_PORT"), out port)) return port;
            try
            {
                string json = File.ReadAllText(Path.Combine(dataDir, "config.json"));
                Match m = Regex.Match(json, "\"port\"\\s*:\\s*(\\d+)");
                if (m.Success && int.TryParse(m.Groups[1].Value, out port)) return port;
            }
            catch (Exception) { }
            return 8420;
        }
    }

    static class EnvPath
    {
        /// <summary>
        /// PATH as a fresh sign-in would see it, plus our own. A tray app started long ago (or by an Explorer that
        /// predates an install) would otherwise miss Node.js or ffmpeg installed since.
        /// </summary>
        public static string Fresh()
        {
            var parts = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Add(parts, seen, Read(Registry.LocalMachine, @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"));
            Add(parts, seen, Read(Registry.CurrentUser, "Environment"));
            Add(parts, seen, Environment.GetEnvironmentVariable("PATH"));
            return string.Join(";", parts);
        }

        static string Read(RegistryKey root, string sub)
        {
            try
            {
                using (RegistryKey k = root.OpenSubKey(sub))
                    return k == null ? null : k.GetValue("Path") as string;
            }
            catch (Exception) { return null; }
        }

        static void Add(List<string> parts, HashSet<string> seen, string value)
        {
            if (value == null) return;
            foreach (string piece in value.Split(';'))
            {
                string t = piece.Trim();
                if (t.Length > 0 && seen.Add(t)) parts.Add(t);
            }
        }
    }

    static class NodeFinder
    {
        public const int MinMajor = 24;

        /// <summary>The first node.exe that is new enough: RUBICON_NODE, then Program Files, then PATH.</summary>
        public static string Find(out string version, out string problem)
        {
            var candidates = new List<string>();
            string env = Environment.GetEnvironmentVariable("RUBICON_NODE");
            if (!string.IsNullOrEmpty(env)) candidates.Add(env);
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"));
            foreach (string dir in EnvPath.Fresh().Split(';'))
            {
                try { candidates.Add(Path.Combine(dir.Trim('"'), "node.exe")); }
                catch (ArgumentException) { }
            }

            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string tooOld = null;
            foreach (string c in candidates)
            {
                string full;
                try { full = Path.GetFullPath(c); }
                catch (Exception) { continue; }
                if (!seen.Add(full) || !File.Exists(full)) continue;
                string v = Version(full);
                int major = Major(v);
                if (major >= MinMajor)
                {
                    version = v;
                    problem = null;
                    return full;
                }
                if (v != null && tooOld == null) tooOld = full + " is " + v;
            }
            version = null;
            problem = tooOld != null
                ? "Node.js " + MinMajor + " or newer is required, but " + tooOld + "."
                : "Node.js " + MinMajor + " or newer is required and wasn't found.";
            return null;
        }

        static string Version(string node)
        {
            try
            {
                var psi = new ProcessStartInfo(node, "--version");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process p = Process.Start(psi))
                {
                    string output = p.StandardOutput.ReadToEnd().Trim();
                    p.WaitForExit(5000);
                    return output.StartsWith("v") ? output : null;
                }
            }
            catch (Exception) { return null; }
        }

        static int Major(string v)
        {
            if (v == null) return 0;
            Match m = Regex.Match(v, @"^v(\d+)\.");
            int major;
            return m.Success && int.TryParse(m.Groups[1].Value, out major) ? major : 0;
        }
    }

    /// <summary>server.log in the data folder, so a run started at sign-in can still be diagnosed.</summary>
    sealed class LogFile : IDisposable
    {
        const long MaxBytes = 5 * 1024 * 1024;
        StreamWriter writer;

        public LogFile(string path)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                var info = new FileInfo(path);
                if (info.Exists && info.Length > MaxBytes)
                {
                    string old = Path.ChangeExtension(path, ".old.log");
                    File.Delete(old);
                    File.Move(path, old);
                }
                var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
                writer = new StreamWriter(stream, new UTF8Encoding(false));
                writer.AutoFlush = true;
            }
            catch (Exception)
            {
                writer = null;
            }
        }

        public void Write(string line)
        {
            if (writer == null) return;
            try { writer.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss  ") + line); }
            catch (Exception) { }
        }

        public void Dispose()
        {
            if (writer != null) writer.Dispose();
            writer = null;
        }
    }

    /// <summary>The control window: status, addresses, server buttons, the startup option and the live log.</summary>
    sealed class MainForm : Form
    {
        const int MaxLogLines = 1500;
        const int TrimLogTo = 1000;

        public event MethodInvoker OpenAppClicked, PairClicked, StartStopClicked, RestartClicked, DataFolderClicked, LogFileClicked;
        public event Action<bool> StartupToggled;

        readonly Label statusDot = new Label();
        readonly Label statusLabel = new Label();
        readonly Label detailLabel = new Label();
        readonly FlowLayoutPanel addressPanel = new FlowLayoutPanel();
        readonly Button openButton, pairButton, startStopButton, restartButton, folderButton;
        readonly CheckBox startupBox = new CheckBox();
        readonly TextBox logBox = new TextBox();
        readonly Queue<string> logLines = new Queue<string>();
        bool settingStartup;

        public MainForm(Icon icon, Image logo)
        {
            SuspendLayout();
            Text = "Rubicon";
            Icon = icon;
            Font = new Font("Segoe UI", 9f);
            AutoScaleDimensions = new SizeF(96f, 96f);
            AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(640, 560);
            MinimumSize = new Size(520, 460);
            StartPosition = FormStartPosition.CenterScreen;

            var root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 1;
            root.Padding = new Padding(18, 14, 18, 18);
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

            // Header: logo, name, status.
            var header = new TableLayoutPanel();
            header.AutoSize = true;
            header.Dock = DockStyle.Top;
            header.ColumnCount = 2;
            header.Margin = Padding.Empty;
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            var pic = new PictureBox();
            pic.Image = logo;
            pic.SizeMode = PictureBoxSizeMode.Zoom;
            pic.Size = new Size(56, 56);
            pic.Margin = new Padding(0, 2, 14, 0);
            var titleStack = new FlowLayoutPanel();
            titleStack.FlowDirection = FlowDirection.TopDown;
            titleStack.WrapContents = false;
            titleStack.AutoSize = true;
            titleStack.Margin = Padding.Empty;
            var title = new Label();
            title.Text = "Rubicon";
            title.AutoSize = true;
            title.Font = new Font("Segoe UI Semibold", 15f);
            title.Margin = Padding.Empty;
            var statusRow = new FlowLayoutPanel();
            statusRow.AutoSize = true;
            statusRow.WrapContents = false;
            statusRow.Margin = new Padding(0, 2, 0, 0);
            statusDot.AutoSize = true;
            statusDot.Text = "●";
            statusDot.Margin = new Padding(0, 0, 2, 0);
            statusLabel.AutoSize = true;
            statusLabel.Font = new Font(Font, FontStyle.Bold);
            statusLabel.Margin = Padding.Empty;
            statusRow.Controls.Add(statusDot);
            statusRow.Controls.Add(statusLabel);
            detailLabel.AutoSize = true;
            detailLabel.MaximumSize = new Size(500, 0);
            detailLabel.ForeColor = SystemColors.GrayText;
            detailLabel.Margin = new Padding(0, 2, 0, 0);
            titleStack.Controls.Add(title);
            titleStack.Controls.Add(statusRow);
            titleStack.Controls.Add(detailLabel);
            header.Controls.Add(pic, 0, 0);
            header.Controls.Add(titleStack, 1, 0);

            // Addresses.
            Label addressHeading = Heading("Addresses");
            addressPanel.FlowDirection = FlowDirection.TopDown;
            addressPanel.WrapContents = false;
            addressPanel.AutoSize = true;
            addressPanel.Margin = new Padding(0, 4, 0, 0);

            // Buttons.
            var buttons = new FlowLayoutPanel();
            buttons.AutoSize = true;
            buttons.Dock = DockStyle.Top;
            buttons.Margin = new Padding(0, 12, 0, 0);
            openButton = MakeButton("Open Rubicon", delegate { Fire(OpenAppClicked); });
            pairButton = MakeButton("Pair a device", delegate { Fire(PairClicked); });
            startStopButton = MakeButton("Stop server", delegate { Fire(StartStopClicked); });
            restartButton = MakeButton("Restart", delegate { Fire(RestartClicked); });
            folderButton = MakeButton("Data folder", delegate { Fire(DataFolderClicked); });
            buttons.Controls.AddRange(new Control[] { openButton, pairButton, startStopButton, restartButton, folderButton });

            // Startup option.
            startupBox.Text = "Start with Windows";
            startupBox.AutoSize = true;
            startupBox.Margin = new Padding(0, 14, 0, 0);
            startupBox.CheckedChanged += delegate
            {
                if (!settingStartup && StartupToggled != null) StartupToggled(startupBox.Checked);
            };
            var startupHint = new Label();
            startupHint.Text = "Starts in the tray with the server running when you sign in. It's listed in Task Manager under Startup apps.";
            startupHint.AutoSize = true;
            startupHint.MaximumSize = new Size(600, 0);
            startupHint.ForeColor = SystemColors.GrayText;
            startupHint.Margin = new Padding(18, 0, 0, 0);

            // Log.
            var logHeader = new FlowLayoutPanel();
            logHeader.AutoSize = true;
            logHeader.WrapContents = false;
            logHeader.Margin = new Padding(0, 16, 0, 4);
            Label logHeading = Heading("Server log");
            logHeading.Margin = Padding.Empty;
            var logLink = new LinkLabel();
            logLink.Text = "Open log file";
            logLink.AutoSize = true;
            logLink.Margin = new Padding(10, 0, 0, 0);
            logLink.LinkClicked += delegate { Fire(LogFileClicked); };
            logHeader.Controls.Add(logHeading);
            logHeader.Controls.Add(logLink);
            logBox.Multiline = true;
            logBox.ReadOnly = true;
            logBox.WordWrap = false;
            logBox.ScrollBars = ScrollBars.Both;
            logBox.MaxLength = 0;
            logBox.BackColor = SystemColors.Window;
            logBox.Font = new Font("Consolas", 9f);
            logBox.Dock = DockStyle.Fill;
            logBox.Margin = Padding.Empty;

            Control[] rows = { header, addressHeading, addressPanel, buttons, startupBox, startupHint, logHeader, logBox };
            root.RowCount = rows.Length;
            for (int i = 0; i < rows.Length; i++)
            {
                root.RowStyles.Add(i == rows.Length - 1 ? new RowStyle(SizeType.Percent, 100f) : new RowStyle(SizeType.AutoSize));
                root.Controls.Add(rows[i], 0, i);
            }
            Controls.Add(root);
            ResumeLayout(true);
        }

        Label Heading(string text)
        {
            var l = new Label();
            l.Text = text;
            l.AutoSize = true;
            l.Font = new Font(Font, FontStyle.Bold);
            l.Margin = new Padding(0, 16, 0, 0);
            return l;
        }

        static Button MakeButton(string text, EventHandler onClick)
        {
            var b = new Button();
            b.Text = text;
            b.AutoSize = true;
            b.MinimumSize = new Size(100, 32);
            b.Padding = new Padding(6, 0, 6, 0);
            b.Margin = new Padding(0, 0, 8, 0);
            b.UseVisualStyleBackColor = true;
            b.Click += onClick;
            return b;
        }

        static void Fire(MethodInvoker handler)
        {
            if (handler != null) handler();
        }

        public static string StateName(ServerState s)
        {
            switch (s)
            {
                case ServerState.Running: return "Running";
                case ServerState.Starting: return "Starting…";
                case ServerState.Stopping: return "Stopping…";
                default: return "Stopped";
            }
        }

        public void SetStatus(ServerState s, string detail, bool isError)
        {
            Color dot;
            switch (s)
            {
                case ServerState.Running: dot = Color.FromArgb(0x1f, 0x9d, 0x55); break;
                case ServerState.Starting:
                case ServerState.Stopping: dot = Color.FromArgb(0xd9, 0x8e, 0x04); break;
                default: dot = Color.FromArgb(0x8a, 0x8f, 0x99); break;
            }
            Color errorColor = Color.FromArgb(0xc4, 0x2b, 0x1c);
            if (isError && s != ServerState.Running) dot = errorColor;
            statusDot.ForeColor = dot;
            statusLabel.Text = StateName(s);
            detailLabel.Text = detail ?? "";
            detailLabel.ForeColor = isError ? errorColor : SystemColors.GrayText;
            detailLabel.Visible = !string.IsNullOrEmpty(detail);
            startStopButton.Text = s == ServerState.Stopped ? "Start server" : "Stop server";
            startStopButton.Enabled = s != ServerState.Stopping;
            restartButton.Enabled = s != ServerState.Stopping;
            openButton.Enabled = s == ServerState.Running;
            pairButton.Enabled = s == ServerState.Running;
        }

        public void SetAddresses(IList<string> urls)
        {
            addressPanel.SuspendLayout();
            while (addressPanel.Controls.Count > 0) addressPanel.Controls[0].Dispose();
            if (urls.Count == 0)
            {
                var none = new Label();
                none.Text = "These appear once the server is running.";
                none.AutoSize = true;
                none.ForeColor = SystemColors.GrayText;
                none.Margin = new Padding(0, 2, 0, 2);
                addressPanel.Controls.Add(none);
            }
            foreach (string u in urls)
            {
                string url = u;
                var link = new LinkLabel();
                link.Text = url;
                link.AutoSize = true;
                link.Margin = new Padding(0, 2, 0, 2);
                link.LinkClicked += delegate
                {
                    try { Process.Start(url); }
                    catch (Exception) { }
                };
                addressPanel.Controls.Add(link);
            }
            addressPanel.ResumeLayout();
        }

        public void SetStartup(bool enabled)
        {
            settingStartup = true;
            startupBox.Checked = enabled;
            settingStartup = false;
        }

        public void AppendLog(string line)
        {
            logLines.Enqueue(line);
            if (logLines.Count > MaxLogLines)
            {
                while (logLines.Count > TrimLogTo) logLines.Dequeue();
                logBox.Text = string.Join("\r\n", logLines.ToArray()) + "\r\n";
                logBox.SelectionStart = logBox.TextLength;
                logBox.ScrollToCaret();
            }
            else
            {
                logBox.AppendText(line + "\r\n");
            }
        }
    }
}
