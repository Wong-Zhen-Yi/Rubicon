// "Pair a device" window: offers a browser invitation, QR code and manual code.
// Talks to the server's /api/control routes with the control token the tray app gave the server at start.
// C# 5 only (see TrayApp.cs).
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Rubicon
{
    /// <summary>JSON over HTTP to /api/control/*, off the UI thread, with results delivered back on it.</summary>
    sealed class ControlClient
    {
        readonly string baseUrl;
        readonly string token;
        readonly Control owner;

        public ControlClient(string baseUrl, string token, Control owner)
        {
            this.baseUrl = baseUrl.TrimEnd('/');
            this.token = token;
            this.owner = owner;
        }

        public void Send(string method, string path, object body, Action<object> ok, Action<string> fail)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                object result = null;
                string error = null;
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create(baseUrl + path);
                    req.Method = method;
                    req.Proxy = null;
                    req.Timeout = 10000;
                    req.Accept = "application/json";
                    req.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
                    if (body == null && method == "POST")
                    {
                        req.ContentLength = 0;
                    }
                    else if (body != null)
                    {
                        byte[] bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(body));
                        req.ContentType = "application/json";
                        req.ContentLength = bytes.Length;
                        using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                    }
                    using (WebResponse resp = req.GetResponse())
                        result = Parse(resp);
                }
                catch (WebException ex)
                {
                    error = ErrorText(ex);
                }
                catch (Exception ex)
                {
                    error = ex.Message;
                }
                if (owner.IsDisposed) return;
                try
                {
                    owner.BeginInvoke((MethodInvoker)delegate
                    {
                        if (owner.IsDisposed) return;
                        if (error != null) { if (fail != null) fail(error); }
                        else if (ok != null) ok(result);
                    });
                }
                catch (InvalidOperationException) { }
            });
        }

        static object Parse(WebResponse resp)
        {
            using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                string text = reader.ReadToEnd();
                return text.Length == 0 ? null : new JavaScriptSerializer().DeserializeObject(text);
            }
        }

        static string ErrorText(WebException ex)
        {
            if (ex.Response == null) return "Couldn't reach the server: " + ex.Message;
            try
            {
                var data = Parse(ex.Response) as Dictionary<string, object>;
                object message;
                if (data != null && data.TryGetValue("error", out message) && message is string) return (string)message;
            }
            catch (Exception) { }
            finally
            {
                ex.Response.Close();
            }
            return ex.Message;
        }
    }

    sealed class PairForm : Form
    {
        static readonly Color Gold = Color.FromArgb(0x9a, 0x67, 0x00);
        static readonly Color Ok = Color.FromArgb(0x1f, 0x8a, 0x4c);
        static readonly Color Bad = Color.FromArgb(0xc4, 0x2b, 0x1c);

        readonly ControlClient client;
        readonly ComboBox addressBox = new ComboBox();
        readonly Label addressLabel = new Label();
        readonly TextBox invitationBox = new TextBox();
        readonly Button copyLinkButton = new Button();
        readonly Label copyStatusLabel = new Label();
        readonly Label manualLabel = new Label();
        readonly Label codeLabel = new Label();
        readonly Label statusLabel = new Label();
        readonly LinkLabel helpLink = new LinkLabel();
        readonly PictureBox qrBox = new PictureBox();
        readonly Button newCodeButton = new Button();
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();

        object[] links;
        string[] rows;
        string code;          // The active permanent code on screen; null while loading.
        string pairedDevice;
        long lastPairedAt;
        bool requesting, polling;

        public PairForm(string baseUrl, string token, Icon icon)
        {
            client = new ControlClient(baseUrl, token, this);
            SuspendLayout();
            Text = "Pair a device";
            Icon = icon;
            Font = new Font("Segoe UI", 9f);
            AutoScaleDimensions = new SizeF(96f, 96f);
            AutoScaleMode = AutoScaleMode.Dpi;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(660, 460);

            var root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.ColumnCount = 2;
            root.RowCount = 3;
            root.Padding = new Padding(18, 14, 18, 16);
            root.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            var intro = new FlowLayoutPanel();
            intro.FlowDirection = FlowDirection.TopDown;
            intro.WrapContents = false;
            intro.AutoSize = true;
            intro.Margin = new Padding(0, 0, 0, 14);
            var title = new Label();
            title.Text = "Pair a device";
            title.AutoSize = true;
            title.Font = new Font("Segoe UI Semibold", 14f);
            title.Margin = Padding.Empty;
            var blurb = new Label();
            blurb.Text = "Scan the QR code, or open this permanent pairing link in a browser on another device.";
            blurb.AutoSize = true;
            blurb.MaximumSize = new Size(620, 0);
            blurb.ForeColor = SystemColors.GrayText;
            blurb.Margin = new Padding(0, 4, 0, 0);
            intro.Controls.Add(title);
            intro.Controls.Add(blurb);

            qrBox.Size = new Size(272, 272);
            qrBox.SizeMode = PictureBoxSizeMode.CenterImage;
            qrBox.BackColor = Color.White;
            qrBox.Margin = new Padding(0, 0, 20, 0);

            var side = new FlowLayoutPanel();
            side.FlowDirection = FlowDirection.TopDown;
            side.WrapContents = false;
            side.Dock = DockStyle.Fill;
            side.Margin = Padding.Empty;
            addressLabel.Text = "Connection for your device";
            addressLabel.AutoSize = true;
            addressLabel.Margin = Padding.Empty;
            addressBox.DropDownStyle = ComboBoxStyle.DropDownList;
            addressBox.Width = 320;
            addressBox.Margin = new Padding(0, 4, 0, 12);
            addressBox.SelectedIndexChanged += delegate { ShowLink(); };
            invitationBox.AccessibleName = "Pairing link";
            invitationBox.ReadOnly = true;
            invitationBox.Width = 320;
            invitationBox.Margin = new Padding(0, 0, 0, 4);
            invitationBox.Enabled = false;
            copyLinkButton.Text = "Copy pairing link";
            copyLinkButton.AutoSize = true;
            copyLinkButton.Margin = Padding.Empty;
            copyLinkButton.Enabled = false;
            copyLinkButton.Click += delegate { CopyLink(); };
            copyStatusLabel.AutoSize = true;
            copyStatusLabel.MaximumSize = new Size(320, 0);
            copyStatusLabel.Margin = new Padding(0, 4, 0, 4);
            helpLink.Text = "Device can't connect?";
            helpLink.AutoSize = true;
            helpLink.Margin = new Padding(0, 4, 0, 4);
            helpLink.Visible = false;
            helpLink.LinkClicked += delegate
            {
                string help = "Connect the device to the same local network as this computer. " +
                    "If you choose a VPN address such as Tailscale, connect the device to that VPN first.";
                if (links != null && links.Length > 1)
                    help += "\n\nIf the address won't open, choose another connection and use the updated link or QR code.";
                MessageBox.Show(this, help, "Device can't connect?", MessageBoxButtons.OK, MessageBoxIcon.Information);
            };
            manualLabel.AutoSize = true;
            manualLabel.MaximumSize = new Size(330, 0);
            manualLabel.ForeColor = SystemColors.GrayText;
            manualLabel.Margin = new Padding(0, 4, 0, 4);
            codeLabel.AutoSize = true;
            codeLabel.Font = new Font("Consolas", 22f, FontStyle.Bold);
            codeLabel.ForeColor = Gold;
            codeLabel.Margin = new Padding(0, 0, 0, 10);
            statusLabel.AutoSize = true;
            statusLabel.MaximumSize = new Size(330, 0);
            statusLabel.Margin = Padding.Empty;
            side.Controls.Add(addressLabel);
            side.Controls.Add(addressBox);
            side.Controls.Add(invitationBox);
            side.Controls.Add(copyLinkButton);
            side.Controls.Add(copyStatusLabel);
            side.Controls.Add(manualLabel);
            side.Controls.Add(codeLabel);
            side.Controls.Add(helpLink);
            side.Controls.Add(statusLabel);

            var buttons = new FlowLayoutPanel();
            buttons.FlowDirection = FlowDirection.RightToLeft;
            buttons.AutoSize = true;
            buttons.Dock = DockStyle.Fill;
            buttons.Margin = new Padding(0, 14, 0, 0);
            var closeButton = new Button();
            closeButton.Text = "Close";
            closeButton.MinimumSize = new Size(100, 32);
            closeButton.AutoSize = true;
            closeButton.Margin = Padding.Empty;
            closeButton.Click += delegate { Close(); };
            newCodeButton.Text = "New code";
            newCodeButton.MinimumSize = new Size(100, 32);
            newCodeButton.AutoSize = true;
            newCodeButton.Margin = new Padding(0, 0, 8, 0);
            newCodeButton.Click += delegate { LoadCode(true); };
            buttons.Controls.Add(closeButton);
            buttons.Controls.Add(newCodeButton);
            CancelButton = closeButton;

            root.Controls.Add(intro, 0, 0);
            root.SetColumnSpan(intro, 2);
            root.Controls.Add(qrBox, 0, 1);
            root.Controls.Add(side, 1, 1);
            root.Controls.Add(buttons, 0, 2);
            root.SetColumnSpan(buttons, 2);
            Controls.Add(root);

            timer.Interval = 2000;
            timer.Tick += delegate { Poll(); };
            SetAddressVisible(false);
            ResumeLayout(true);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            LoadCode(false);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            timer.Stop();
            base.OnFormClosed(e);
        }

        void LoadCode(bool reset)
        {
            if (requesting) return;
            timer.Stop();
            requesting = true;
            newCodeButton.Enabled = false;
            ClearInvitation();
            object payload = reset ? new Dictionary<string, object> { { "reset", true } } : null;
            client.Send("POST", "/api/control/pair", payload, delegate(object result)
            {
                requesting = false;
                newCodeButton.Enabled = true;
                if (IsDisposed) return;
                var p = (Dictionary<string, object>)result;
                links = (object[])p["links"];
                if (links.Length == 0)
                {
                    SetAddressVisible(false);
                    helpLink.Visible = false;
                    SetStatus("Other devices can't reach the server: it only accepts connections from this computer. " +
                        "Set \"host\" to \"0.0.0.0\" in config.json in the data folder, then restart the server.", Bad);
                    return;
                }
                code = (string)p["code"];
                pairedDevice = null;
                object pairedAtObj;
                lastPairedAt = p.TryGetValue("pairedAt", out pairedAtObj) && pairedAtObj != null
                    ? Convert.ToInt64(pairedAtObj) : 0;
                codeLabel.Text = code;
                codeLabel.ForeColor = Gold;
                newCodeButton.Text = "New code";

                int keep = addressBox.SelectedIndex;
                addressBox.BeginUpdate();
                addressBox.Items.Clear();
                foreach (object o in links)
                {
                    var link = (Dictionary<string, object>)o;
                    addressBox.Items.Add((string)link["label"] + ": " + Origin((string)link["url"]));
                }
                addressBox.EndUpdate();
                SetAddressVisible(links.Length > 1);
                addressBox.SelectedIndex = keep >= 0 && keep < links.Length ? keep : 0;
                helpLink.Visible = true;
                ShowLink();
                SetStatus(reset
                    ? "New permanent pairing link created. Waiting for your device…"
                    : "Waiting for your device… This link does not expire.", SystemColors.GrayText);
                timer.Start();
            }, delegate(string error)
            {
                requesting = false;
                newCodeButton.Enabled = true;
                SetStatus(error, Bad);
            });
        }

        void ShowLink()
        {
            if (code == null || links == null || addressBox.SelectedIndex < 0 || addressBox.SelectedIndex >= links.Length) return;
            var link = (Dictionary<string, object>)links[addressBox.SelectedIndex];
            rows = Array.ConvertAll((object[])link["rows"], delegate(object o) { return (string)o; });
            DrawQr();
            invitationBox.Text = (string)link["url"];
            invitationBox.Enabled = true;
            copyLinkButton.Enabled = true;
            copyStatusLabel.Text = "";
            manualLabel.Text = "Or open " + Origin(invitationBox.Text) + " in the other device's browser and enter this code.";
        }

        void CopyLink()
        {
            if (code == null) return;
            try
            {
                Clipboard.SetText(invitationBox.Text);
                copyStatusLabel.Text = "Pairing link copied.";
            }
            catch (ExternalException)
            {
                invitationBox.Focus();
                invitationBox.SelectAll();
                copyStatusLabel.Text = "Link selected. Press Ctrl+C to copy it.";
            }
        }

        void Poll()
        {
            if (code == null || polling) return; // A slow server gets one question at a time.
            polling = true;
            string polled = code;
            client.Send("GET", "/api/control/pair/" + polled, null, delegate(object result)
            {
                polling = false;
                var s = result as Dictionary<string, object>;
                if (s == null || polled != code) return;
                string status = (string)s["status"];
                if (status == "expired")
                {
                    code = null;
                    LoadCode(false);
                }
                else if (status == "paired")
                {
                    object pairedAtObj;
                    long pairedAt = s.TryGetValue("pairedAt", out pairedAtObj) && pairedAtObj != null
                        ? Convert.ToInt64(pairedAtObj) : 0;
                    if (pairedAt != 0 && pairedAt != lastPairedAt)
                    {
                        lastPairedAt = pairedAt;
                        pairedDevice = (string)s["device"];
                        SetStatus("✓ Paired " + pairedDevice + ". This link does not expire.", Ok);
                    }
                }
            }, delegate { polling = false; });
        }

        void DrawQr()
        {
            if (rows == null) return;
            const int quiet = 4;
            int n = rows.Length;
            int total = n + quiet * 2;
            int scale = Math.Max(1, Math.Min(qrBox.ClientSize.Width, qrBox.ClientSize.Height) / total);
            var bmp = new Bitmap(total * scale, total * scale);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.White);
                for (int y = 0; y < n; y++)
                {
                    for (int x = 0; x < n; x++)
                    {
                        if (rows[y][x] == '1') g.FillRectangle(Brushes.Black, (x + quiet) * scale, (y + quiet) * scale, scale, scale);
                    }
                }
            }
            Image old = qrBox.Image;
            qrBox.Image = bmp;
            if (old != null) old.Dispose();
        }

        void ClearInvitation()
        {
            rows = null;
            Image old = qrBox.Image;
            qrBox.Image = null;
            if (old != null) old.Dispose();
            invitationBox.Text = "";
            invitationBox.Enabled = false;
            copyLinkButton.Enabled = false;
            copyStatusLabel.Text = "";
            codeLabel.Text = "";
            manualLabel.Text = "";
        }

        void SetAddressVisible(bool visible)
        {
            addressLabel.Visible = visible;
            addressBox.Visible = visible;
        }

        void SetStatus(string text, Color color)
        {
            statusLabel.Text = text;
            statusLabel.ForeColor = color;
        }

        static string Origin(string url)
        {
            int i = url.IndexOf("/#/", StringComparison.Ordinal);
            return i < 0 ? url : url.Substring(0, i);
        }
    }
}
