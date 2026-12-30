use crate::{
    bridge::{self, Bridge},
    native, outbox,
    pairing::{self, Config, Result, Session},
    updater,
};
use std::{fs, path::PathBuf, process::Command, sync::Mutex, thread, time::Duration};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

struct Desktop {
    root: PathBuf,
    client: reqwest::Client,
    config: Mutex<Config>,
    active: Mutex<Option<(Session, Bridge)>>,
    dialog: Mutex<()>,
    consumer: tokio::sync::Mutex<()>,
    updating: tokio::sync::Mutex<()>,
    quick: MenuItem<tauri::Wry>,
}

impl Desktop {
    fn session(&self) -> Option<Session> {
        self.active.lock().unwrap().as_ref().map(|(s, _)| s.clone())
    }
    fn url(&self) -> Option<url::Url> {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, b)| b.url.clone())
    }
}

fn inform(msg: impl Into<String>) {
    let msg = msg.into();
    thread::spawn(move || native::notice(&msg));
}

fn open(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        pair(app, None)
    }
}

fn activate(app: &AppHandle, s: Session, visible: bool) -> Result<()> {
    let state = app.state::<Desktop>();
    let handle = app.clone();
    let bridge =
        tauri::async_runtime::block_on(bridge::start(s.clone(), state.client.clone(), move || {
            pair(&handle, None)
        }))
        .map_err(|_| "本地服务启动失败")?;
    let url = bridge.url.clone();
    *state.active.lock().unwrap() = Some((s, bridge));
    let error = "主窗口创建失败";
    if let Some(w) = app.get_webview_window("main") {
        w.navigate(url).map_err(|_| error)?;
        if visible {
            open(app)
        }
    } else {
        let handle = app.clone();
        let is_dark = native::dark();
        let w = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
            .title("Folio")
            .background_color(native::background(is_dark))
            .inner_size(1200., 810.)
            .min_inner_size(760., 520.)
            .center()
            .visible(visible)
            .focused(visible)
            .on_navigation(move |u| {
                handle
                    .state::<Desktop>()
                    .url()
                    .is_some_and(|allowed| u.origin() == allowed.origin())
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build()
            .map_err(|_| error)?;
        if let Ok(hwnd) = w.hwnd() {
            native::backdrop(hwnd.0, false, is_dark)
        }
    }
    sync(app, false);
    Ok(())
}

fn pair(app: &AppHandle, link: Option<String>) {
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<Desktop>();
        let Ok(_guard) = state.dialog.try_lock() else {
            return;
        };
        let result = (|| -> Result<()> {
            let initial = state.config.lock().unwrap().server_origin.clone();
            let (server, input) = if let Some(link) = link {
                (initial, link)
            } else if let Some(values) =
                native::form(&initial, true).map_err(|_| "配对窗口创建失败")?
            {
                values
            } else {
                return Ok(());
            };
            let session = Session::parse(&server, &input)?;
            if !native::confirm(&format!(
                "将设备令牌发送到以下服务器并更换配对？\n\n{}",
                session.origin
            )) {
                return Ok(());
            }
            if !tauri::async_runtime::block_on(session.valid(&state.client))? {
                return Err("需要有效的所有者设备令牌");
            }
            {
                let mut config = state.config.lock().unwrap();
                let next = Config {
                    server_origin: session.origin.clone(),
                    shortcut: config.shortcut.clone(),
                };
                let old = Session::read().map_err(|_| "无法读取 Windows 凭据")?;
                session.write().map_err(|_| "无法保存 Windows 凭据")?;
                if next.save(&state.root).is_err() {
                    match old {
                        Some(old) => old.write(),
                        None => Session::delete(),
                    }
                    .map_err(|_| "配置与凭据恢复失败，请重新配对")?;
                    return Err("设置保存失败，原配对已恢复");
                }
                *config = next;
            }
            activate(&app, session, true)
        })();
        if let Err(msg) = result {
            native::notice(msg)
        }
    });
}

fn shortcut(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<Desktop>();
        let Ok(_guard) = state.dialog.try_lock() else {
            return;
        };
        let old = state.config.lock().unwrap().shortcut.clone();
        let next = match native::form(&old, false) {
            Ok(Some((value, _))) => value.trim().to_string(),
            Ok(None) => return,
            Err(_) => return native::notice("快捷键窗口创建失败"),
        };
        let keys = app.global_shortcut();
        if old == next && keys.is_registered(old.as_str()) {
            return;
        }
        if keys.register(next.as_str()).is_err() {
            return native::notice("快捷键无效或已被其他程序占用。原设置保持不变。");
        }
        let mut config = state.config.lock().unwrap();
        let new = Config {
            shortcut: next.clone(),
            server_origin: config.server_origin.clone(),
        };
        if new.save(&state.root).is_err() {
            let _ = keys.unregister(next.as_str());
            return native::notice("快捷键设置保存失败");
        }
        *config = new;
        if old != next && keys.is_registered(old.as_str()) && keys.unregister(old.as_str()).is_err()
        {
            native::notice("旧快捷键未能释放，重启 Folio 后生效")
        }
        let _ = state.quick.set_text(format!("快速记录 ({next})"));
    });
}

fn toggle(app: &AppHandle) {
    if app.state::<Desktop>().session().is_none() {
        return pair(app, None);
    }
    let Some(w) = app.get_webview_window("quick-capture") else {
        return;
    };
    if w.is_visible().unwrap_or(false) {
        let _ = w.hide();
        return;
    }
    if let Ok(Some(m)) = app
        .cursor_position()
        .and_then(|p| app.monitor_from_point(p.x, p.y))
    {
        let area = m.work_area();
        let width = (560. * m.scale_factor()) as i32;
        let x = area.position.x + (area.size.width as i32 - width) / 2;
        let y = area.position.y + area.size.height as i32 / 5;
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = w.show();
    let _ = w.set_focus();
}

fn quick_only(window: &WebviewWindow) -> Result<()> {
    if window.label() != "quick-capture" {
        return Err("窗口无权操作");
    }
    Ok(())
}

#[tauri::command]
fn dismiss(window: WebviewWindow) -> Result<()> {
    quick_only(&window)?;
    window.hide().map_err(|_| "无法收起窗口")
}

#[tauri::command]
fn workspace(window: WebviewWindow, app: AppHandle) -> Result<String> {
    quick_only(&window)?;
    app.state::<Desktop>()
        .session()
        .map(|s| s.origin)
        .ok_or("请先配对")
}

#[tauri::command]
fn capture(window: WebviewWindow, app: AppHandle, text: String, origin: String) -> Result<()> {
    quick_only(&window)?;
    let state = app.state::<Desktop>();
    let s = state.session().ok_or("请先配对")?;
    if s.origin != origin {
        return Err("配对已更换，请核对草稿");
    }
    outbox::Entry::new(s.origin, text)
        .enqueue(&state.root.join("outbox"))
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::InvalidInput {
                "请输入正文"
            } else {
                "本地写入失败，请检查磁盘"
            }
        })?;
    sync(&app, false);
    Ok(())
}

fn sync(app: &AppHandle, manual: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        let _guard = state.consumer.lock().await;
        let Some(s) = state.session() else {
            if manual {
                pair(&app, None)
            }
            return;
        };
        match outbox::sync(&state.root.join("outbox"), &s, &state.client).await {
            Ok(r) if manual || r.refused > 0 => {
                let mut summary = format!("已发送 {} 条，待处理 {} 条。", r.sent, r.pending);
                if r.refused > 0 {
                    summary.push_str(&format!(
                        "\n服务器拒绝 {} 条，原文保存在 outbox\\refused。",
                        r.refused
                    ));
                }
                inform(summary);
            }
            Err(_) if manual => inform("读取或更新离线队列失败，请检查本地目录"),
            _ => {}
        }
    });
}

fn update(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        let Ok(_guard) = state.updating.try_lock() else {
            return;
        };
        let Some(s) = state.session() else {
            return pair(&app, None);
        };
        match updater::check(&state.client, &s, &state.root).await {
            Ok(None) => inform("当前没有可用的新版本"),
            Err(msg) => inform(msg),
            Ok(Some(file)) => {
                if Command::new("explorer.exe")
                    .arg("/select,")
                    .arg(&file)
                    .spawn()
                    .is_err()
                {
                    inform(format!("安装包已验证，请手动打开\n{}", file.display()));
                }
            }
        }
    });
}

fn dispatch(app: &AppHandle, args: Vec<String>, startup: bool) {
    let link = args.iter().skip(1).find(|v| v.starts_with("folio://"));
    if let Some(link) = link.filter(|v| v.starts_with("folio://pair?")) {
        return pair(app, Some(link.clone()));
    }
    let quick = link.is_some_and(|v| matches!(v.as_str(), "folio://capture" | "folio://capture/"));
    if startup {
        let state = app.state::<Desktop>();
        match Session::read() {
            Ok(Some(s)) if s.origin == state.config.lock().unwrap().server_origin => {
                if let Err(msg) = activate(app, s, !quick && !args.iter().any(|a| a == "--tray")) {
                    return inform(msg);
                }
            }
            Ok(_) => return pair(app, None),
            Err(_) => return inform("无法读取 Windows 凭据，请检查凭据管理器"),
        }
    }
    if quick {
        toggle(app)
    } else if !startup {
        open(app)
    }
}

fn setup(app: &mut tauri::App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let root =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("缺少 LOCALAPPDATA")?).join("Folio");
    fs::create_dir_all(&root)?;
    let config = Config::load(&root)?;
    let hotkey = config.shortcut.clone();
    let item = |id: &str, name: &str| MenuItem::with_id(app, id, name, true, None::<&str>);
    let quick = item("quick", &format!("快速记录 ({hotkey})"))?;
    let auto = CheckMenuItem::with_id(
        app,
        "auto",
        "开机自启",
        true,
        native::autostart(),
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &quick,
            &item("main", "打开 Folio 主窗口")?,
            &item("sync", "同步离线队列")?,
            &item("update", "检查更新")?,
            &item("pair", "更换设备配对")?,
            &item("shortcut", "设置快捷键")?,
            &auto,
            &item("quit", "退出")?,
        ],
    )?;
    app.manage(Desktop {
        root,
        client: pairing::client()?,
        config: Mutex::new(config),
        active: Mutex::new(None),
        dialog: Mutex::new(()),
        consumer: tokio::sync::Mutex::new(()),
        updating: tokio::sync::Mutex::new(()),
        quick,
    });
    let w = WebviewWindowBuilder::new(
        app,
        "quick-capture",
        WebviewUrl::App("quick-capture.html".into()),
    )
    .title("Folio 快速记录")
    .inner_size(560., 168.)
    .decorations(false)
    .transparent(true)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .on_navigation(|u| u.host_str() == Some("tauri.localhost") || u.scheme() == "tauri")
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .build()?;
    native::backdrop(w.hwnd()?.0, true, native::dark());
    TrayIconBuilder::new()
        .icon(app.default_window_icon().ok_or("缺少图标")?.clone())
        .tooltip("Folio")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "quick" => toggle(app),
            "main" => open(app),
            "sync" => sync(app, true),
            "update" => update(app),
            "pair" => pair(app, None),
            "shortcut" => shortcut(app),
            "quit" => app.exit(0),
            "auto" => {
                if auto
                    .is_checked()
                    .map_or(true, |checked| native::set_autostart(checked).is_err())
                {
                    let _ = auto.set_checked(native::autostart());
                    inform("开机自启设置失败");
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                toggle(tray.app_handle())
            }
        })
        .build(app)?;
    if app.global_shortcut().register(hotkey.as_str()).is_err() {
        app.state::<Desktop>().quick.set_text("快速记录 (未绑定)")?;
        inform(format!(
            "{hotkey} 无法注册。可从托盘快速记录或设置其他快捷键。"
        ));
    }
    if native::register_scheme().is_err() {
        inform("folio:// 链接注册失败，仍可在托盘手动配对")
    }
    let handle = app.handle().clone();
    thread::spawn(move || dispatch(&handle, std::env::args().collect(), true));
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            sync(&handle, false)
        }
    });
    Ok(())
}

pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if app.try_state::<Desktop>().is_some() {
                dispatch(app, args, false)
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle(app)
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![capture, dismiss, workspace])
        .setup(setup)
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            WindowEvent::ThemeChanged(theme) => {
                let is_dark = *theme == tauri::Theme::Dark;
                let overlay = window.label() == "quick-capture";
                if let Ok(hwnd) = window.hwnd() {
                    native::backdrop(hwnd.0, overlay, is_dark);
                }
                if !overlay {
                    if let Some(main) = window.get_webview_window("main") {
                        let _ = main.set_background_color(Some(native::background(is_dark)));
                    }
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!());
    if result.is_err() {
        native::notice("Folio 启动失败，请检查本地配置和 WebView2 环境")
    }
}
