using System;
using System.Drawing;
using System.Windows.Forms;

internal static class Fixture
{
    [STAThread] static void Main()
    {
        Application.EnableVisualStyles();
        using (var window = new Form { Text = "DeepStudent Desktop Test " + System.Diagnostics.Process.GetCurrentProcess().Id,
            ClientSize = new Size(420, 240), StartPosition = FormStartPosition.CenterScreen })
        {
            int hits = 0;
            var field = new TextBox { Text = "sample", Location = new Point(40, 40), Width = 340 };
            var button = new Button { Text = "Apply sample", Bounds = new Rectangle(130, 95, 160, 40) };
            var status = new Label { Text = "Waiting", Bounds = new Rectangle(40, 165, 340, 32) };
            button.Click += delegate {
                status.Text = field.Text + " => " + (++hits);
                Console.WriteLine(status.Text);
            };
            window.Controls.AddRange(new Control[] { field, button, status });
            using (var timer = new Timer { Interval = 600000 }) {
                timer.Tick += delegate { window.Close(); };
                timer.Start();
                Application.Run(window);
            }
        }
    }
}
