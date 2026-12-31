use crate::{
    bridge::{self, Bridge, FloatCommand},
    native, outbox,
    pairing::{self, Config, Result, Session},
    updater,
};
use std::{
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const FLOAT_WIDTH: f64 = 320.;
const FLOAT_HEIGHT_OPEN: f64 = 316.;
const FLOAT_HEIGHT_COLLAPSED: f64 = 44.;

struct Desktop {
    root: PathBuf,
    client: reqwest::Client,
    config: Mutex<Config>,
    save_lock: Mutex<()>,
    float_save_gen: AtomicU64,
    active: Mutex<Option<(Session, Bridge)>>,
    dialog: Mutex<()>,
    consumer: tokio::sync::Mutex<()>,
    updating: tokio::sync::Mutex<()>,
    quick: MenuItem<tauri::Wry>,
    float_menu: CheckMenuItem<tauri::Wry>,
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

fn float_target_pos(app: &AppHandle, saved: (Option<i32>, Option<i32>)) -> Option<PhysicalPosition<i32>> {
    if let (Some(x), Some(y)) = saved {
        if let Ok(monitors) = app.available_monitors() {
            let on_any = monitors.iter().any(|m| {
                let a = m.work_area();
                let right = a.position.x + a.size.width as i32;
                let bottom = a.position.y + a.size.height as i32;
                x >= a.position.x - 160 && x <= right - 80 && y >= a.position.y && y <= bottom - 40
            });
            if on_any {
                return Some(PhysicalPosition::new(x, y));
            }
        }
    }
    let m = app.primary_monitor().ok().flatten()?;
    let area = m.work_area();
    let scale = m.scale_factor();
    let w = (FLOAT_WIDTH * scale) as i32;
    let margin = (20. * scale) as i32;
    Some(PhysicalPosition::new(
        area.position.x + area.size.width as i32 - w - margin,
        area.position.y + margin,
    ))
}

fn save_config_async(app: &AppHandle, delay_ms: u64, gen: Option<u64>) {
    let app = app.clone();
    thread::spawn(move || {
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
        let state = app.state::<Desktop>();
        if let Some(expected) = gen {
            if state.float_save_gen.load(Ordering::SeqCst) != expected {
                return;
            }
        }
        let _save = state.save_lock.lock().unwrap();
        let snapshot = state.config.lock().unwrap().clone();
        let _ = snapshot.save(&state.root);
    });
}

fn ensure_float_window(app: &AppHandle, mini_url: url::Url, visible: bool, collapsed: bool) {
    let height = if collapsed {
        FLOAT_HEIGHT_COLLAPSED
    } else {
        FLOAT_HEIGHT_OPEN
    };
    let saved = {
        let state = app.state::<Desktop>();
        let cfg = state.config.lock().unwrap();
        (cfg.float_x, cfg.float_y)
    };
    if let Some(w) = app.get_webview_window("today-float") {
        let _ = w.set_size(LogicalSize::new(FLOAT_WIDTH, height));
        let _ = w.navigate(mini_url);
        if visible {
            let _ = w.unminimize();
            if let Some(pos) = float_target_pos(app, saved) {
                let _ = w.set_position(pos);
            }
            let _ = w.show();
        } else {
            let _ = w.hide();
        }
        return;
    }
    let handle = app.clone();
    let is_dark = native::dark();
    if let Ok(w) = WebviewWindowBuilder::new(app, "today-float", WebviewUrl::External(mini_url))
        .title("Folio 今日浮窗")
        .inner_size(FLOAT_WIDTH, height)
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(visible)
        .focused(false)
        .on_navigation(move |u| {
            handle
                .state::<Desktop>()
                .url()
                .is_some_and(|allowed| u.origin() == allowed.origin())
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
    {
        if let Some(pos) = float_target_pos(app, saved) {
            let _ = w.set_position(pos);
        }
        if let Ok(hwnd) = w.hwnd() {
            native::backdrop(hwnd.0, true, is_dark);
        }
        let still_visible = app.state::<Desktop>().config.lock().unwrap().float_visible;
        if !still_visible {
            let _ = w.hide();
        }
    }
}

fn set_float_visible(app: &AppHandle, visible: bool) {
    let state = app.state::<Desktop>();
    let _ = state.float_menu.set_checked(visible);
    let (saved, collapsed) = {
        let mut cfg = state.config.lock().unwrap();
        cfg.float_visible = visible;
        ((cfg.float_x, cfg.float_y), cfg.float_collapsed)
    };
    save_config_async(app, 0, None);
    if let Some(w) = app.get_webview_window("today-float") {
        if visible {
            let _ = w.unminimize();
            if let Some(pos) = float_target_pos(app, saved) {
                let _ = w.set_position(pos);
            }
            let _ = w.show();
        } else {
            let _ = w.hide();
        }
    } else if visible {
        let urls = state
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, b)| (b.mini_url.clone(), b.mini_collapsed_url.clone()));
        if let Some((open_url, collapsed_url)) = urls {
            // Never construct a WebView synchronously inside a Windows tray event handler.
            let handle = app.clone();
            let target_url = if collapsed { collapsed_url } else { open_url };
            thread::spawn(move || ensure_float_window(&handle, target_url, true, collapsed));
        } else {
            pair(app, None);
        }
    }
}

fn handle_float_command(app: &AppHandle, cmd: FloatCommand) {
    match cmd {
        FloatCommand::Drag => {
            if let Some(w) = app.get_webview_window("today-float") {
                let _ = w.start_dragging();
            }
        }
        FloatCommand::Collapse(collapsed) => {
            let state = app.state::<Desktop>();
            {
                let mut cfg = state.config.lock().unwrap();
                cfg.float_collapsed = collapsed;
            }
            save_config_async(app, 0, None);
            if let Some(w) = app.get_webview_window("today-float") {
                let height = if collapsed {
                    FLOAT_HEIGHT_COLLAPSED
                } else {
                    FLOAT_HEIGHT_OPEN
                };
                let _ = w.set_size(LogicalSize::new(FLOAT_WIDTH, height));
            }
        }
        FloatCommand::OpenMain => open(app),
        FloatCommand::Hide => set_float_visible(app, false),
    }
}

fn activate(app: &AppHandle, s: Session, visible: bool) -> Result<()> {
    let state = app.state::<Desktop>();
    let handle = app.clone();
    let float_handle = app.clone();
    let bridge = tauri::async_runtime::block_on(bridge::start(
        s.clone(),
        state.client.clone(),
        move || pair(&handle, None),
        move |cmd| handle_float_command(&float_handle, cmd),
    ))
    .map_err(|_| "本地服务启动失败")?;
    let url = bridge.url.clone();
    let mini_open = bridge.mini_url.clone();
    let mini_collapsed = bridge.mini_collapsed_url.clone();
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
    let (float_visible, float_collapsed) = {
        let cfg = state.config.lock().unwrap();
        (cfg.float_visible, cfg.float_collapsed)
    };
    ensure_float_window(
        app,
        if float_collapsed {
            mini_collapsed
        } else {
            mini_open
        },
        float_visible,
        float_collapsed,
    );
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
                let _save = state.save_lock.lock().unwrap();
                let mut config = state.config.lock().unwrap();
                let mut next = config.clone();
                next.server_origin = session.origin.clone();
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
        let save_ok = {
            let _save = state.save_lock.lock().unwrap();
            let mut config = state.config.lock().unwrap();
            let mut new = config.clone();
            new.shortcut = next.clone();
            if new.save(&state.root).is_ok() {
                *config = new;
                true
            } else {
                false
            }
        };
        if !save_ok {
            let _ = keys.unregister(next.as_str());
            return native::notice("快捷键设置保存失败");
        }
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
    let float_checked = config.float_visible;
    let item = |id: &str, name: &str| MenuItem::with_id(app, id, name, true, None::<&str>);
    let quick = item("quick", &format!("快速记录 ({hotkey})"))?;
    let float_menu = CheckMenuItem::with_id(
        app,
        "float",
        "今日浮窗（置顶）",
        true,
        float_checked,
        None::<&str>,
    )?;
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
            &float_menu,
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
        save_lock: Mutex::new(()),
        float_save_gen: AtomicU64::new(0),
        active: Mutex::new(None),
        dialog: Mutex::new(()),
        consumer: tokio::sync::Mutex::new(()),
        updating: tokio::sync::Mutex::new(()),
        quick,
        float_menu: float_menu.clone(),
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
            "float" => {
                let checked = float_menu.is_checked().unwrap_or(false);
                set_float_visible(app, checked);
            }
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
                if window.label() == "today-float" {
                    set_float_visible(window.app_handle(), false);
                } else {
                    let _ = window.hide();
                }
            }
            WindowEvent::Moved(pos) if window.label() == "today-float" => {
                if window.is_visible().unwrap_or(false)
                    && !window.is_minimized().unwrap_or(false)
                    && pos.x > -10_000
                    && pos.y > -10_000
                {
                    let state = window.app_handle().state::<Desktop>();
                    let changed = {
                        let mut cfg = state.config.lock().unwrap();
                        if cfg.float_x != Some(pos.x) || cfg.float_y != Some(pos.y) {
                            cfg.float_x = Some(pos.x);
                            cfg.float_y = Some(pos.y);
                            true
                        } else {
                            false
                        }
                    };
                    if changed {
                        let gen = state.float_save_gen.fetch_add(1, Ordering::SeqCst) + 1;
                        save_config_async(window.app_handle(), 400, Some(gen));
                    }
                }
            }
            WindowEvent::ThemeChanged(theme) => {
                let is_dark = *theme == tauri::Theme::Dark;
                let overlay = matches!(window.label(), "quick-capture" | "today-float");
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
