using System;
using System.Windows.Forms;

public class SimulatorFixture : Form {
    readonly string mode;
    public SimulatorFixture(string mode) {
        this.mode = mode;
        Text = "CIQ Simulator - Fixture Forerunner® (1.0.0)";
        Width = 420;
        Height = 260;
        if (mode == "maximized") WindowState = FormWindowState.Maximized;
        if (mode == "minimized") WindowState = FormWindowState.Minimized;
        if (mode == "menus") Menu = BuildMenu();
    }
    // Shaped like the simulator's: "Not Connected" comes before "Connected".
    MainMenu BuildMenu() {
        var notConnected = new MenuItem("&Not Connected") { Checked = true };
        var connected = new MenuItem("&Connected\tCtrl+B");
        notConnected.Click += delegate { notConnected.Checked = true; connected.Checked = false; };
        connected.Click += delegate { notConnected.Checked = false; connected.Checked = true; };
        var quiet = new MenuItem("Do Not Disturb");
        quiet.Click += delegate { quiet.Checked = !quiet.Checked; };
        var memory = new MenuItem("View Memory");
        // No owner, so Windows may call this one the main window.
        memory.Click += delegate { Message("Active Memory", "Peak Memory: 13.6kB").Show(); };
        return new MainMenu(new[] {
            new MenuItem("&File", new[] { memory }),
            new MenuItem("&Settings", new[] { new MenuItem("BLE", new[] { notConnected, connected }), new MenuItem("-"), quiet }),
            new MenuItem("S&imulation", new[] { new MenuItem("Complications") { Enabled = false } }),
            new MenuItem("&Help", new[] { new MenuItem("About") }),
        });
    }
    static Form Message(string title, string text) {
        var form = new Form { Text = title, Width = 300, Height = 160 };
        form.Controls.Add(new Label { Text = text, Left = 10, Top = 10, Width = 260 });
        var ok = new Button { Text = "OK", Left = 10, Top = 60 };
        ok.Click += delegate { form.Close(); };
        form.Controls.Add(ok);
        return form;
    }
    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        if (mode == "warning") { Message("Warning", "Luminance exceeds 10%").ShowDialog(this); return; }
        if (mode != "editor" && mode != "hold-editor" && mode != "modal-editor") return;
        var editor = new Form { Text = "Modify Object Store", Width = 300, Height = 160 };
        var cancel = new Button { Text = "Cancel" };
        cancel.Click += delegate { if (mode != "hold-editor") editor.Close(); };
        editor.Controls.Add(cancel);
        if (mode == "modal-editor") editor.ShowDialog(this);
        else editor.Show(this);
    }
    [STAThread]
    public static void Main(string[] args) {
        Application.Run(new SimulatorFixture(args.Length > 0 ? args[0] : "normal"));
    }
}
