using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Installer
{
    private const string Product = "FunASR Desktop";
    private const string Executable = "FunASR Desktop.exe";
    private const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\FunASRDesktop";
    private static readonly string InstallRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Product);
    private static readonly string Shortcut = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.Programs), Product + ".lnk");
    private static string CurrentExe { get { return Assembly.GetExecutingAssembly().Location; } }

    private static string CreateWork()
    {
        string directory = Path.Combine(Path.GetTempPath(), "funasr-setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        return directory;
    }

    private static void WaitForProcess(int pid)
    {
        try
        {
            using (Process process = Process.GetProcessById(pid))
                if (!process.WaitForExit(45000)) throw new IOException("应用在 45 秒内未退出。");
        }
        catch (ArgumentException) { }
    }

    private static void EnsureClosed(bool waitForChildren = false)
    {
        foreach (Process process in Process.GetProcessesByName(Product))
        {
            using (process)
            {
                try
                {
                    if (String.Equals(process.MainModule.FileName, Path.Combine(InstallRoot, Executable),
                                      StringComparison.OrdinalIgnoreCase) &&
                        (!waitForChildren || !process.WaitForExit(4000)))
                        throw new IOException("请先退出已安装的 FunASR Desktop。");
                }
                catch (System.ComponentModel.Win32Exception) { }
                catch (InvalidOperationException) { }
            }
        }
    }

    private static void SetRegistration(bool installed)
    {
        if (!installed)
        {
            Registry.CurrentUser.DeleteSubKeyTree(RegistryPath, false);
            if (File.Exists(Shortcut)) File.Delete(Shortcut);
            return;
        }
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RegistryPath))
        {
            key.SetValue("DisplayName", Product);
            key.SetValue("DisplayVersion", VersionString());
            key.SetValue("Publisher", "kasinglee");
            key.SetValue("InstallLocation", InstallRoot);
            key.SetValue("DisplayIcon", Path.Combine(InstallRoot, Executable));
            key.SetValue("UninstallString", "\"" + Path.Combine(InstallRoot, "Uninstall.exe") + "\" --uninstall");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
        }
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(shellType);
        object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { Shortcut });
        Type shortcutType = shortcut.GetType();
        shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { Path.Combine(InstallRoot, Executable) });
        shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { InstallRoot });
        shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
    }

    private static string VersionString()
    {
        return Assembly.GetExecutingAssembly().GetName().Version.ToString(3);
    }

    private static void ExtractPayload(string directory)
    {
        Assembly assembly = Assembly.GetExecutingAssembly();
        using (Stream payload = assembly.GetManifestResourceStream("FunASR.Payload.zip"))
        using (Stream signature = assembly.GetManifestResourceStream("FunASR.Payload.sha256"))
        {
            if (payload == null || signature == null) throw new IOException("安装包缺少应用文件。");
            string expected = new StreamReader(signature).ReadToEnd().Trim();
            string actual;
            using (SHA256 hash = SHA256.Create())
                actual = BitConverter.ToString(hash.ComputeHash(payload)).Replace("-", "").ToLowerInvariant();
            if (actual != expected) throw new IOException("安装包 SHA-256 校验失败。");
            payload.Position = 0;
            Directory.CreateDirectory(directory);
            string prefix = Path.GetFullPath(directory) + Path.DirectorySeparatorChar;
            using (ZipArchive zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                foreach (ZipArchiveEntry item in zip.Entries)
                {
                    if (item.FullName.Contains(":")) throw new IOException("安装包文件路径无效。");
                    string target = Path.GetFullPath(Path.Combine(directory, item.FullName));
                    if (target == directory && String.IsNullOrEmpty(item.Name)) continue;
                    if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("安装包包含越界文件路径。");
                    if (String.IsNullOrEmpty(item.Name)) Directory.CreateDirectory(target);
                    else
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        using (Stream input = item.Open())
                        using (FileStream output = new FileStream(target, FileMode.CreateNew, FileAccess.Write))
                            input.CopyTo(output);
                    }
                }
            }
            if (!File.Exists(Path.Combine(directory, Executable)) ||
                !File.Exists(Path.Combine(directory, "resources", "app", "package.json")))
                throw new IOException("安装包缺少程序入口。");
        }
    }

    private static void RemoveDirectory(string directory)
    {
        for (int attempt = 0; Directory.Exists(directory); attempt++)
        {
            try { Directory.Delete(directory, true); }
            catch (IOException) { if (attempt == 11) throw; Thread.Sleep(250); }
            catch (UnauthorizedAccessException) { if (attempt == 11) throw; Thread.Sleep(250); }
        }
    }

    private static void Install(int pid, Action<string> status)
    {
        if (pid > 0) WaitForProcess(pid);
        EnsureClosed(pid > 0);
        Directory.CreateDirectory(Path.GetDirectoryName(InstallRoot));
        string token = Guid.NewGuid().ToString("N");
        string stage = InstallRoot + ".stage-" + token;
        string backup = InstallRoot + ".backup-" + token;
        string work = CreateWork();
        string ready = Path.Combine(work, "ready");
        bool installed = false;
        bool hasBackup = false;
        bool healthy = false;
        Process started = null;
        try
        {
            status("正在校验并解压应用…");
            ExtractPayload(stage);
            if (Directory.Exists(InstallRoot))
            {
                Directory.Move(InstallRoot, backup);
                hasBackup = true;
            }
            Directory.Move(stage, InstallRoot);
            installed = true;
            status("正在确认新版本能启动…");
            started = Process.Start(new ProcessStartInfo(Path.Combine(InstallRoot, Executable),
                "\"--health-file=" + ready + "\"") { WorkingDirectory = InstallRoot });
            Stopwatch timer = Stopwatch.StartNew();
            while (timer.Elapsed < TimeSpan.FromSeconds(45))
            {
                if (File.Exists(ready) && File.ReadAllText(ready) == VersionString())
                {
                    SetRegistration(true);
                    healthy = true;
                    break;
                }
                if (started.HasExited) break;
                Thread.Sleep(150);
            }
            if (!healthy) throw new IOException("新版本未通过启动检查。");
            try { if (hasBackup) RemoveDirectory(backup); } catch (IOException) { }
            status("安装完成");
        }
        catch
        {
            if (!healthy)
            {
                if (started != null && !started.HasExited) { started.Kill(); started.WaitForExit(10000); }
                if (installed) RemoveDirectory(InstallRoot);
                if (hasBackup) Directory.Move(backup, InstallRoot);
                if (pid > 0 && hasBackup) Process.Start(Path.Combine(InstallRoot, Executable));
            }
            throw;
        }
        finally
        {
            if (started != null) started.Dispose();
            RemoveDirectory(stage);
            RemoveDirectory(work);
        }
    }

    private static void Uninstall()
    {
        EnsureClosed();
        if (String.Equals(Path.GetDirectoryName(CurrentExe), InstallRoot, StringComparison.OrdinalIgnoreCase))
        {
            string copy = Path.Combine(CreateWork(), "Uninstall.exe");
            File.Copy(CurrentExe, copy);
            Process.Start(copy, "--uninstall-worker " + Process.GetCurrentProcess().Id);
            return;
        }
        RemoveDirectory(InstallRoot);
        SetRegistration(false);
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length > 0)
            {
                using (Mutex guard = new Mutex(false, "Local\\FunASRDesktopInstaller"))
                {
                    if (!guard.WaitOne(TimeSpan.FromSeconds(15))) throw new IOException("另一个安装任务正在运行。");
                    if (args[0] == "--install") Install(0, _ => {});
                    else if (args[0] == "--update" && args.Length == 2) Install(Int32.Parse(args[1]), _ => {});
                    else if (args[0] == "--uninstall") Uninstall();
                    else if (args[0] == "--uninstall-worker" && args.Length == 2)
                    {
                        WaitForProcess(Int32.Parse(args[1]));
                        Uninstall();
                    }
                    else return 2;
                    guard.ReleaseMutex();
                }
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Form form = new Form { Text = Product + " Setup", Width = 540, Height = 245,
                BackColor = Color.FromArgb(29, 31, 36), ForeColor = Color.White,
                StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.FixedDialog,
                MaximizeBox = false, Font = new Font("Microsoft YaHei UI", 10) };
            Label title = new Label { Text = Product + "  " + VersionString(), Left = 24, Top = 22,
                AutoSize = true, Font = new Font("Segoe UI", 18) };
            Label status = new Label { Text = "为当前 Windows 用户安装", Left = 26, Top = 75, Width = 465, Height = 40 };
            Button button = new Button { Text = "安装并启动", Left = 26, Top = 126, Width = 144, Height = 35,
                BackColor = Color.FromArgb(53, 105, 219), FlatStyle = FlatStyle.Flat };
            form.FormClosing += (sender, eventArgs) => { if (!button.Enabled) eventArgs.Cancel = true; };
            button.Click += async (sender, eventArgs) =>
            {
                button.Enabled = false;
                try
                {
                    await Task.Run(() =>
                    {
                        using (Mutex guard = new Mutex(false, "Local\\FunASRDesktopInstaller"))
                        {
                            if (!guard.WaitOne(0)) throw new IOException("另一个安装任务正在运行。");
                            Install(0, text => form.BeginInvoke(new Action(() => status.Text = text)));
                            guard.ReleaseMutex();
                        }
                    });
                    button.Enabled = true;
                    form.Close();
                }
                catch (Exception error) { status.Text = error.Message; button.Enabled = true; }
            };
            form.Controls.AddRange(new Control[] { title, status, button });
            Application.Run(form);
            return 0;
        }
        catch (Exception error)
        {
            try { File.WriteAllText(Path.Combine(Path.GetTempPath(), "funasr-installer-error.txt"), error.ToString()); }
            catch (IOException) { }
            if (args.Length > 0 && args[0] == "--update")
                MessageBox.Show(error.Message, Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
