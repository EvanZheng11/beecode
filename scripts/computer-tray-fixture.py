"""只供 test-computer-x11.sh 在独立总线和显示器上模拟托盘应用。"""

import os
from pathlib import Path

import dbus
import dbus.service
import gi
from dbus.mainloop.glib import DBusGMainLoop

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

if not os.environ.get("CODEG_VIRTUAL_XVFB_PID"):
    raise SystemExit("需要独立的测试桌面")

DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
item_name = f"org.kde.StatusNotifierItem-{os.getpid()}-1"
window = Gtk.Window(title="BeeCodeTrayFixture")
window.add(Gtk.Entry())
state = Path.home() / "tray-activations"


class Properties(dbus.service.Object):
    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="ss", out_signature="v")
    def Get(self, interface, prop):
        return self.GetAll(interface)[prop]

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface == "org.kde.StatusNotifierWatcher":
            return {"RegisteredStatusNotifierItems": dbus.Array([item_name], signature="s")}
        marker = Path.home() / "show-during-query"
        if marker.exists():
            window.show_all()
            window.get_display().sync()
            marker.unlink()
        return {"ItemIsMenu": dbus.Boolean(False)}


class Item(Properties):
    @dbus.service.method("org.kde.StatusNotifierItem", in_signature="ii")
    def Activate(self, x, y):
        with state.open("a") as output:
            output.write("activate\n")
        if window.get_visible():
            window.hide()
        else:
            window.show_all()


item = Item(bus, "/StatusNotifierItem")
watcher = Properties(bus, "/StatusNotifierWatcher")
item_service = dbus.service.BusName(item_name, bus=bus, do_not_queue=True)
watcher_service = dbus.service.BusName("org.kde.StatusNotifierWatcher", bus=bus, do_not_queue=True)


def hide_on_request():
    marker = Path.home() / "hide-window"
    if marker.exists():
        window.hide()
        window.get_display().sync()
        marker.unlink()
    return True


GLib.timeout_add(40, hide_on_request)
Gtk.main()
