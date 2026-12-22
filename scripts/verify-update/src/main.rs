//! Offline check of the same detached signature format used by Tauri.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args_os().skip(1);
    let installer = fs::read(args.next().ok_or("missing installer")?)?;
    let key = String::from_utf8(
        STANDARD.decode(args.next().ok_or("missing public key")?.as_encoded_bytes())?,
    )?;
    let signature = String::from_utf8(
        STANDARD.decode(args.next().ok_or("missing signature")?.as_encoded_bytes())?,
    )?;
    PublicKey::decode(&key)?.verify(&installer, &Signature::decode(&signature)?, true)?;
    println!("MostMail updater signature OK");
    Ok(())
}
