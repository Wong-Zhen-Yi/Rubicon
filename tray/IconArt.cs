// Draws the app icon (the same picture as web/icon.svg) at any size, and writes it as a .ico file.
// build.ps1 also loads this file to generate tray/icon.ico before compiling.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace OpenVideoStream
{
    public static class IconArt
    {
        static readonly Color Background = Color.FromArgb(0x14, 0x18, 0x23);
        static readonly Color Screen = Color.FromArgb(0xeb, 0xe6, 0xda);
        static readonly Color Play = Color.FromArgb(0xf2, 0xb5, 0x44);
        static readonly Color PlayIdle = Color.FromArgb(0x7d, 0x83, 0x8f);

        /// <summary>Renders the icon. active=false greys out the play triangle (server stopped).</summary>
        public static Bitmap Render(int size, bool active)
        {
            var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                // Pixel (i, j) covers [i, i+1), so the SVG's half-unit strokes land on whole pixels at 16/32/48 px.
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.Clear(Color.Transparent);
                float s = size / 64f;
                g.ScaleTransform(s, s);
                using (var path = RoundedRect(0, 0, 64, 64, 14))
                using (var brush = new SolidBrush(Background))
                    g.FillPath(brush, path);
                using (var pen = new Pen(Screen, 4f))
                {
                    pen.LineJoin = LineJoin.Round;
                    g.DrawRectangle(pen, 10, 18, 44, 28);
                }
                using (var brush = new SolidBrush(active ? Play : PlayIdle))
                    g.FillPolygon(brush, new[] { new PointF(27, 25), new PointF(27, 39), new PointF(39, 32) });
            }
            return bmp;
        }

        static GraphicsPath RoundedRect(float x, float y, float w, float h, float r)
        {
            float d = r * 2;
            var p = new GraphicsPath();
            p.AddArc(x, y, d, d, 180, 90);
            p.AddArc(x + w - d, y, d, d, 270, 90);
            p.AddArc(x + w - d, y + h - d, d, d, 0, 90);
            p.AddArc(x, y + h - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        /// <summary>Writes a multi-size .ico: 32-bit DIB frames up to 64 px, PNG for 256 px.</summary>
        public static void WriteIco(string path)
        {
            int[] sizes = { 16, 20, 24, 32, 40, 48, 64, 256 };
            var frames = new List<byte[]>();
            foreach (int size in sizes)
            {
                using (var bmp = Render(size, true))
                    frames.Add(size >= 256 ? Png(bmp) : Dib(bmp));
            }
            using (var fs = File.Create(path))
            using (var w = new BinaryWriter(fs))
            {
                w.Write((short)0);
                w.Write((short)1);
                w.Write((short)sizes.Length);
                int offset = 6 + 16 * sizes.Length;
                for (int i = 0; i < sizes.Length; i++)
                {
                    byte dim = (byte)(sizes[i] >= 256 ? 0 : sizes[i]);
                    w.Write(dim);
                    w.Write(dim);
                    w.Write((byte)0);
                    w.Write((byte)0);
                    w.Write((short)1);
                    w.Write((short)32);
                    w.Write(frames[i].Length);
                    w.Write(offset);
                    offset += frames[i].Length;
                }
                foreach (byte[] f in frames) w.Write(f);
            }
        }

        static byte[] Png(Bitmap bmp)
        {
            using (var ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Png);
                return ms.ToArray();
            }
        }

        static byte[] Dib(Bitmap bmp)
        {
            int n = bmp.Width;
            int maskStride = ((n + 31) / 32) * 4;
            using (var ms = new MemoryStream())
            using (var w = new BinaryWriter(ms))
            {
                // BITMAPINFOHEADER; the height covers the colour rows plus the AND mask rows.
                w.Write(40);
                w.Write(n);
                w.Write(n * 2);
                w.Write((short)1);
                w.Write((short)32);
                w.Write(0);
                w.Write(n * n * 4 + maskStride * n);
                w.Write(0);
                w.Write(0);
                w.Write(0);
                w.Write(0);
                BitmapData data = bmp.LockBits(new Rectangle(0, 0, n, n), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    var row = new byte[n * 4];
                    for (int y = n - 1; y >= 0; y--)
                    {
                        Marshal.Copy(data.Scan0 + y * data.Stride, row, 0, row.Length);
                        w.Write(row);
                    }
                }
                finally
                {
                    bmp.UnlockBits(data);
                }
                // An all-zero AND mask: transparency comes from the alpha channel.
                w.Write(new byte[maskStride * n]);
                w.Flush();
                return ms.ToArray();
            }
        }
    }
}
