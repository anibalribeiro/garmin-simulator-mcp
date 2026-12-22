import Toybox.Application;
import Toybox.Graphics;
import Toybox.Lang;
import Toybox.System;
import Toybox.WatchUi;

class TestFaceApp extends Application.AppBase {
    function initialize() {
        AppBase.initialize();
    }

    function getInitialView() as [Views] or [Views, InputDelegates] {
        return [new TestFaceView(), new TestFaceDelegate()];
    }
}

//! Shows the battery, and logs what the simulator tells it.
class TestFaceView extends WatchUi.WatchFace {
    private var _asleep as Boolean = false;
    private var _logged as String = "";

    function initialize() {
        WatchFace.initialize();
    }

    function onUpdate(dc as Dc) as Void {
        var battery = System.getSystemStats().battery.format("%d");
        var phone = System.getDeviceSettings().phoneConnected ? "CONNECTED" : "ALONE";
        var line = "BATTERY " + battery + " PHONE " + phone;
        if (!line.equals(_logged)) {
            System.println(line);
            _logged = line;
        }
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_BLACK);
        dc.clear();
        // Asleep, only a few pixels stay lit, as always-on screens require.
        dc.drawText(dc.getWidth() / 2, dc.getHeight() / 2, _asleep ? Graphics.FONT_XTINY : Graphics.FONT_LARGE,
            battery, Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
    }

    function onEnterSleep() as Void {
        _asleep = true;
        System.println("SLEEP");
        WatchUi.requestUpdate();
    }

    function onExitSleep() as Void {
        _asleep = false;
        System.println("WAKE");
        WatchUi.requestUpdate();
    }
}

//! Logs where a long press lands, which proves that input is aimed right.
class TestFaceDelegate extends WatchUi.WatchFaceDelegate {
    function initialize() {
        WatchFaceDelegate.initialize();
    }

    function onPress(event as ClickEvent) as Boolean {
        var at = event.getCoordinates();
        System.println("PRESS " + at[0] + "," + at[1]);
        return true;
    }
}
