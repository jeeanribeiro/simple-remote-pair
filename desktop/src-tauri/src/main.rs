// ScreenInvite desktop app.
//
// Runs the same session server the `npx` build uses (screen sharing over
// WebRTC, remote input via a native injector) in-process, then opens a window
// on the home view. Guests join from a browser.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod device_store;
mod hub;
mod injector;
mod keymap;
mod online_control;
mod protocol;
mod server;

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use injector::Injector;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let data_directory = handle.path().app_local_data_dir().ok();
            tauri::async_runtime::spawn(async move {
                let injector = Injector::spawn();
                let public_ip = local_ip_address::local_ip()
                    .map(|ip| ip.to_string())
                    .unwrap_or_else(|_| "127.0.0.1".to_string());
                // Bind all interfaces so LAN guests can reach us; port 0 asks the
                // OS for a free port.
                let bind = SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0));
                let control_token: Arc<str> = Arc::from(online_control::new_token());
                let displays = handle.clone();
                let eligible: online_control::CaptureEligibility = Arc::new(move || {
                    #[cfg(target_os = "linux")]
                    if injector::is_wayland_session() {
                        return Err("Online control runs in view-only mode on Wayland.");
                    }
                    match displays.available_monitors() {
                        Ok(monitors) if monitors.len() == 1 => Ok(()),
                        Ok(monitors) if monitors.len() > 1 => {
                            Err("Online control requires a single connected display.")
                        }
                        Ok(_) | Err(_) => Err("ScreenInvite could not verify a single display."),
                    }
                });
                match server::serve(bind, public_ip, injector, control_token.clone(), eligible, data_directory).await {
                    Ok(running) => {
                        println!(
                            "ScreenInvite listening — guests: {} — control: {}",
                            running.public_base,
                            if running.injector_available {
                                "enabled"
                            } else {
                                "view-only"
                            },
                        );
                        // Load the window on localhost: a secure context, which
                        // getDisplayMedia requires. Guests use the LAN base the
                        // server injects into the page.
                        let origin = format!("http://localhost:{}", running.port);
                        let url = format!("{origin}/#/");
                        #[cfg(all(target_os = "linux", feature = "wayland-experimental"))]
                        let wayland_capability = if injector::is_wayland_session() {
                            "Object.defineProperty(window, '__screenInviteWaylandCapture__', { value: true });"
                        } else {
                            ""
                        };
                        #[cfg(not(all(target_os = "linux", feature = "wayland-experimental")))]
                        let wayland_capability = "";
                        let window_capability = format!(
                            "if (window.top === window && location.origin === {origin:?}) {{ Object.defineProperty(window, '__screenInviteDesktopToken__', {{ value: {control_token:?} }}); {wayland_capability} }}"
                        );
                        let build = WebviewWindowBuilder::new(
                            &handle,
                            "main",
                            WebviewUrl::External(url.parse().expect("valid url")),
                        )
                        .initialization_script(window_capability)
                        .title("ScreenInvite")
                        .inner_size(1100.0, 760.0)
                        .min_inner_size(720.0, 560.0);
                        if let Err(err) = build.build() {
                            eprintln!("failed to open window: {err}");
                            handle.exit(1);
                        }
                    }
                    Err(err) => {
                        eprintln!("failed to start server: {err}");
                        handle.exit(1);
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ScreenInvite");
}
