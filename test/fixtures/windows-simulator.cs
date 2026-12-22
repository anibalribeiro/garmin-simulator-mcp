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
        var battery = new MenuItem("Set Battery Status");
        battery.Click += delegate { EditBattery(); };
        return new MainMenu(new[] {
            new MenuItem("&File", new[] { memory }),
            new MenuItem("&Settings", new[] { new MenuItem("BLE", new[] { notConnected, connected }), new MenuItem("-"), quiet, battery }),
            new MenuItem("S&imulation", new[] { new MenuItem("Complications") { Enabled = false } }),
            new MenuItem("&Help", new[] { new MenuItem("About") }),
        });
    }
    // The simulator's number boxes are a text field with a pair of arrows beside it.
    class Arrows : Control {
        public Arrows() { SetStyle(ControlStyles.UserPaint, false); }
        protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ClassName = "msctls_updown32"; return p; } }
    }
    // Afterwards it says what the program received, which is not always what the controls show.
    void EditBattery() {
        var form = new Form { Text = "Set Battery Status", Width = 460, Height = 230 };
        var percent = new TextBox { Text = "50.0" };
        var arrows = new Arrows { Left = 362, Top = 10, Width = 16, Height = 20 };
        form.Controls.Add(arrows);
        var charging = new CheckBox { Width = 20 };
        var kind = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        kind.Items.AddRange(new object[] { "Temporal Event", "Sleep Event", "Wake Event" });
        kind.SelectedIndex = 0;
        string chosen = "none";
        kind.SelectedIndexChanged += delegate { chosen = (string)kind.SelectedItem; };
        var date = new DateTimePicker { Format = DateTimePickerFormat.Custom, CustomFormat = "yyyy-MM-dd HH:mm:ss", Value = new DateTime(2020, 1, 31, 10, 0, 0) };
        var row = 0;
        foreach (var field in new[] { Tuple.Create("Battery Percentage:", (Control)percent), Tuple.Create("Battery Charging:", (Control)charging), Tuple.Create("Event Type:", (Control)kind), Tuple.Create("Date:", (Control)date) }) {
            form.Controls.Add(new Label { Text = field.Item1, AutoSize = true, Left = 10, Top = 13 + row * 30 });
            field.Item2.Left = 160; field.Item2.Top = 10 + row * 30; if (field.Item2 != charging) field.Item2.Width = 200;
            form.Controls.Add(field.Item2); row++;
        }
        var ok = new Button { Text = "OK", Left = 160, Top = 140, DialogResult = DialogResult.OK };
        form.Controls.Add(ok);
        form.Controls.Add(new Button { Text = "Cancel", Left = 250, Top = 140, DialogResult = DialogResult.Cancel });
        if (form.ShowDialog(this) != DialogResult.OK) return;
        Message("Received", String.Format(System.Globalization.CultureInfo.InvariantCulture, "{0} {1} {2} {3:yyyy-MM-dd HH:mm:ss}", percent.Text, charging.Checked, chosen, date.Value)).Show();
    }
    static Form Message(string title, string text) {
        var form = new Form { Text = title, Width = 300, Height = 160 };
        form.Controls.Add(new Label { Text = text, Left = 10, Top = 10, Width = 260 });
        var ok = new Button { Text = "OK", Left = 10, Top = 60 };
        ok.Click += delegate { form.Close(); };
        form.Controls.Add(ok);
        return form;
    }
    // Stays on top of the simulator without becoming the active window.
    class Cover : Form {
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x8; return p; } } // WS_EX_TOPMOST
    }
    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        if (mode == "covered") { new Cover { Text = "Cover", StartPosition = FormStartPosition.Manual, Bounds = Bounds }.Show(); return; }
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
