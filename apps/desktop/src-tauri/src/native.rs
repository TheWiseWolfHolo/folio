use std::{io, ptr::null_mut};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::GetDpiForSystem, Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
    },
};
use winreg::{enums::*, RegKey};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

pub fn notice(text: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(text).as_ptr(),
            w!("Folio"),
            MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND,
        );
    }
}

pub fn confirm(text: &str) -> bool {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(text).as_ptr(),
            w!("Folio"),
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        ) == IDYES
    }
}

pub fn dark() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|k| k.get_value::<u32, _>("AppsUseLightTheme"))
        .is_ok_and(|v| v == 0)
}

// Win32 COLORREF stores red in the low byte.
const fn color_ref(rgb: u32) -> u32 {
    rgb.swap_bytes() >> 8
}

fn paper(is_dark: bool) -> u32 {
    if is_dark {
        0x12110f
    } else {
        0xefebe3
    }
}

fn ink(is_dark: bool) -> u32 {
    if is_dark {
        0xf2efe9
    } else {
        0x1a1815
    }
}

pub fn background(is_dark: bool) -> tauri::window::Color {
    let [_, r, g, b] = paper(is_dark).to_be_bytes();
    tauri::window::Color(r, g, b, 255)
}

pub fn backdrop(hwnd: HWND, overlay: bool, is_dark: bool) {
    for (attr, value) in [
        (DWMWA_USE_IMMERSIVE_DARK_MODE, is_dark as i32),
        (DWMWA_CAPTION_COLOR, color_ref(paper(is_dark)) as i32),
        (DWMWA_TEXT_COLOR, color_ref(ink(is_dark)) as i32),
        (DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND),
        (
            DWMWA_SYSTEMBACKDROP_TYPE,
            if overlay {
                DWMSBT_TRANSIENTWINDOW
            } else {
                DWMSBT_MAINWINDOW
            },
        ),
    ] {
        // Older DWM versions can decline a cosmetic attribute.
        unsafe {
            DwmSetWindowAttribute(hwnd, attr as u32, (&value as *const i32).cast(), 4);
        }
    }
}

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "FolioDesktop";
fn exe() -> io::Result<String> {
    Ok(format!("\"{}\"", std::env::current_exe()?.display()))
}
pub fn autostart() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN)
        .and_then(|k| k.get_value::<String, _>(NAME))
        .is_ok_and(|value| exe().is_ok_and(|e| value == format!("{e} --tray")))
}
pub fn set_autostart(enabled: bool) -> io::Result<()> {
    let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN)?;
    if enabled {
        k.set_value(NAME, &format!("{} --tray", exe()?))
    } else {
        k.delete_value(NAME)
    }
}
pub fn register_scheme() -> io::Result<()> {
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(r"Software\Classes\folio")?;
    key.set_value("", &"URL:Folio")?;
    key.set_value("URL Protocol", &"")?;
    key.create_subkey(r"shell\open\command")?
        .0
        .set_value("", &format!("{} \"%1\"", exe()?))
}

const DONE: u32 = WM_APP + 1;
const CLASS: *const u16 = w!("FolioDesktopForm");

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND if matches!(wp & 0xffff, 1 | 2) => {
            PostMessageW(hwnd, DONE, wp & 0xffff, 0);
            0
        }
        WM_CLOSE => {
            PostMessageW(hwnd, DONE, 2, 0);
            0
        }
        WM_SETTINGCHANGE | WM_THEMECHANGED => {
            let is_dark = dark();
            if GetWindowLongPtrW(hwnd, GWLP_USERDATA) != is_dark as isize {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, is_dark as isize);
                backdrop(hwnd, false, is_dark);
                RedrawWindow(
                    hwnd,
                    null_mut(),
                    null_mut(),
                    RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN,
                );
            }
            DefWindowProcW(hwnd, msg, wp, lp)
        }
        WM_CTLCOLORSTATIC | WM_CTLCOLOREDIT | WM_ERASEBKGND => {
            let is_dark = GetWindowLongPtrW(hwnd, GWLP_USERDATA) != 0;
            let bg = color_ref(paper(is_dark));
            let accent = color_ref(if is_dark { 0xf06a42 } else { 0xde4b24 });
            let field = color_ref(if is_dark { 0x1e1c19 } else { 0xfbf9f5 });
            let dc = wp as HDC;
            let color = if msg == WM_CTLCOLOREDIT { field } else { bg };
            let brush = GetStockObject(DC_BRUSH);
            SetDCBrushColor(dc, color);
            if msg == WM_ERASEBKGND {
                let mut rect = RECT::default();
                GetClientRect(hwnd, &mut rect);
                FillRect(dc, &rect, brush);
                return 1;
            }
            SetBkColor(dc, color);
            SetTextColor(
                dc,
                if GetDlgCtrlID(lp as HWND) == 10 {
                    accent
                } else {
                    color_ref(ink(is_dark))
                },
            );
            brush as isize
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

unsafe fn read_text(control: HWND) -> String {
    let mut buf = vec![0u16; GetWindowTextLengthW(control) as usize + 1];
    let len = GetWindowTextW(control, buf.as_mut_ptr(), buf.len() as i32);
    String::from_utf16_lossy(&buf[..len as usize])
}

// A dedicated Windows message loop keeps pasted credentials out of the webview.
pub fn form(initial: &str, pairing: bool) -> io::Result<Option<(String, String)>> {
    unsafe {
        let instance = GetModuleHandleW(null_mut());
        let class = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: instance,
            lpszClassName: CLASS,
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS {
            return Err(io::Error::last_os_error());
        }
        let px = |n: i32| n * GetDpiForSystem() as i32 / 96;
        let height = if pairing { 315 } else { 232 };
        let mut frame = RECT {
            right: px(470),
            bottom: px(height),
            ..Default::default()
        };
        let style = WS_CAPTION | WS_SYSMENU;
        AdjustWindowRect(&mut frame, style, 0);
        let (width, height) = (frame.right - frame.left, frame.bottom - frame.top);
        let window = CreateWindowExW(
            WS_EX_APPWINDOW,
            CLASS,
            w!("Folio"),
            style,
            (GetSystemMetrics(SM_CXSCREEN) - width) / 2,
            (GetSystemMetrics(SM_CYSCREEN) - height) / 2,
            width,
            height,
            null_mut(),
            null_mut(),
            instance,
            null_mut(),
        );
        if window.is_null() {
            return Err(io::Error::last_os_error());
        }
        let is_dark = dark();
        SetWindowLongPtrW(window, GWLP_USERDATA, is_dark as isize);
        backdrop(window, false, is_dark);
        let font = |size, weight| {
            CreateFontW(
                -px(size),
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                1,
                0,
                0,
                5,
                0,
                w!("Segoe UI Variable"),
            )
        };
        let normal = font(15, 400);
        let display = font(24, 600);
        let child = |kind, caption: &str, styles, x, y, width, height, id: usize, f: HFONT| {
            let control = CreateWindowExW(
                0,
                kind,
                wide(caption).as_ptr(),
                WS_CHILD | WS_VISIBLE | styles,
                px(x),
                px(y),
                px(width),
                px(height),
                window,
                id as HMENU,
                instance,
                null_mut(),
            );
            SendMessageW(control, WM_SETFONT, f as usize, 1);
            control
        };
        child(
            w!("STATIC"),
            if pairing {
                "Folio    设备配对"
            } else {
                "Folio    快速记录快捷键"
            },
            0,
            26,
            21,
            410,
            38,
            10,
            display,
        );
        child(
            w!("STATIC"),
            if pairing {
                "服务器地址（例如 https://folio.example.com）"
            } else {
                "组合键，例如 Ctrl+Shift+Space"
            },
            0,
            27,
            76,
            410,
            21,
            11,
            normal,
        );
        let input_style = WS_TABSTOP | WS_BORDER | ES_AUTOHSCROLL as u32;
        let first = child(
            w!("EDIT"),
            initial,
            input_style,
            27,
            101,
            416,
            32,
            12,
            normal,
        );
        let second = if pairing {
            child(
                w!("STATIC"),
                "粘贴配对链接或所有者设备令牌",
                0,
                27,
                154,
                416,
                21,
                13,
                normal,
            );
            child(
                w!("EDIT"),
                "",
                input_style | ES_PASSWORD as u32,
                27,
                179,
                416,
                32,
                14,
                normal,
            )
        } else {
            null_mut()
        };
        let y = if pairing { 251 } else { 168 };
        child(w!("BUTTON"), "取消", WS_TABSTOP, 218, y, 100, 36, 2, normal);
        child(
            w!("BUTTON"),
            if pairing { "验证并配对" } else { "保存" },
            WS_TABSTOP | BS_DEFPUSHBUTTON as u32,
            330,
            y,
            113,
            36,
            1,
            normal,
        );
        ShowWindow(window, SW_SHOW);
        SetForegroundWindow(window);
        SetFocus(if pairing && !initial.is_empty() {
            second
        } else {
            first
        });
        let mut msg = MSG::default();
        let mut result = None;
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if msg.message == DONE || (msg.message == WM_KEYDOWN && matches!(msg.wParam, 13 | 27)) {
                if msg.wParam == 1 || msg.wParam == 13 {
                    result = Some((
                        read_text(first),
                        if pairing {
                            read_text(second)
                        } else {
                            String::new()
                        },
                    ));
                }
                break;
            }
            if IsDialogMessageW(window, &msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        DestroyWindow(window);
        DeleteObject(normal);
        DeleteObject(display);
        Ok(result)
    }
}
