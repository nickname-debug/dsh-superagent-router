/** Scheduling helpers: peak/off-peak windows and a CPU load sampler. */

import { cpus } from 'node:os';

/** Peak-pricing windows in local time: queue expensive tasks until off-peak. */
export function createPeakPolicy(config) {
  const guard = config?.peakGuard === true;
  const windows = (Array.isArray(config?.peakWindows) ? config.peakWindows : ['09:00-12:00', '14:00-18:00'])
    .map((raw) => {
      const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(raw).trim());
      if (match === null) return undefined;
      const start = Number(match[1]) * 60 + Number(match[2]);
      const end = Number(match[3]) * 60 + Number(match[4]);
      return end > start ? { start, end } : undefined;
    })
    .filter((item) => item !== undefined);
  const days = Array.isArray(config?.peakDays)
    ? config.peakDays.map((day) => Number(day)).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    : [1, 2, 3, 4, 5];
  const holidays = Array.isArray(config?.peakHolidays) ? config.peakHolidays.map((day) => String(day).trim()) : [];
  const maxDelayMs = Number.isFinite(config?.peakMaxDelayHours) && config.peakMaxDelayHours > 0
    ? Math.round(config.peakMaxDelayHours * 3_600_000)
    : 4 * 3_600_000;

  const isPeakTime = (date = new Date()) => {
    if (!guard || windows.length === 0) return false;
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    if (holidays.includes(key)) return false;
    if (!days.includes(date.getDay())) return false;
    const minutes = date.getHours() * 60 + date.getMinutes();
    return windows.some((window) => minutes >= window.start && minutes < window.end);
  };

  const nextOffPeakAt = (from = Date.now()) => {
    const start = new Date(from);
    start.setSeconds(0, 0);
    for (let offset = 0; offset <= 7 * 24 * 60; offset += 1) {
      const candidate = new Date(start.getTime() + offset * 60_000);
      if (!isPeakTime(candidate)) return candidate.getTime();
    }
    return from + 60 * 60_000;
  };

  return { guard, maxDelayMs, isPeakTime, nextOffPeakAt };
}

/** Node's no-loadavg platforms need a delta of os.cpus() samples; this tracks that. */
export function createCpuSampler(config) {
  const guard = config?.cpuGuard !== false;
  const highPercent = Number.isFinite(config?.cpuHighPercent) ? config.cpuHighPercent : 65;
  const resumePercent = Number.isFinite(config?.cpuResumePercent) ? config.cpuResumePercent : 45;
  const sampleMs = Number.isInteger(config?.cpuSampleMs) && config.cpuSampleMs >= 1000 ? config.cpuSampleMs : 3000;
  let previous = cpus().map((cpu) => cpu.times);
  let percent = 0;

  const sample = () => {
    const now = cpus();
    let idle = 0;
    let total = 0;
    const sum = (times) => times.user + times.nice + times.sys + times.irq + times.idle;
    now.forEach((cpu, index) => {
      const prev = previous[index] ?? cpu.times;
      total += sum(cpu.times) - sum(prev);
      idle += cpu.times.idle - prev.idle;
    });
    previous = now.map((cpu) => cpu.times);
    percent = total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
  };
  sample();

  return { guard, highPercent, resumePercent, sampleMs, sample, get percent() { return percent; } };
}
