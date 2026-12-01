const tickSeconds = 1e-12;
function timelineTick(seconds) {
  return Math.trunc(seconds / tickSeconds + 0.5);
}
function coversTimelineTime(time, start, end) {
  const tick = timelineTick(time);
  return tick >= timelineTick(start) && tick < timelineTick(end);
}
export {
  coversTimelineTime,
  timelineTick
};
