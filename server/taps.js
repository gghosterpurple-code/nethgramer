'use strict';

const PER_STAR = 10;
const DAILY_STARS = 20_000;
const DAY = 86400000;
const INTERVAL = 100; // до 10 нажатий в секунду, с запасом на задержки сети
const BURST = 5;

// Лимит и темп общие для всех сессий аккаунта. Клиент не задаёт сумму или время.
function starTap(user, attempt, now = Date.now()) {
  const day = Math.floor(now / DAY);
  const state = user.tapReward?.day === day ? user.tapReward : { day, taps:0, next:0 };
  const info = { type:'tap_state', day, perStar:PER_STAR, limit:DAILY_STARS,
    resetIn:(day + 1) * DAY - now, taps:state.taps };
  if (!attempt || state.taps >= DAILY_STARS * PER_STAR) return info;
  if (state.next > now + (BURST - 1) * INTERVAL) return null;
  state.next = Math.max(now, state.next) + INTERVAL;
  user.tapReward = state;
  state.taps++;
  if (state.taps === 1) return { ...info, taps:1 };
  if (state.taps % PER_STAR) return { type:'tap_step', taps:state.taps };
  return { ...info, taps:state.taps, reward:1 };
}

module.exports = { starTap };
