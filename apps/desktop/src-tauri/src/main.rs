#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod desktop;
mod native;
mod outbox;
mod pairing;
mod updater;

fn main() {
    desktop::run();
}
