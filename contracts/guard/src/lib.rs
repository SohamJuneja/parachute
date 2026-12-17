#![no_std]
//! Guard contract placeholder. No Parachute logic yet: this crate exists so the
//! workspace builds and hosts the Blend v2 compatibility spike under tests/.
//! `health` is a pure mirror of Blend v2 health factor math used by the spike.

pub mod health;

use soroban_sdk::contract;

#[contract]
pub struct Guard;
