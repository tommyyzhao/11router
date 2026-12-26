const clock = new Intl.DateTimeFormat("en-US", {
  hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export const formatClockTime = clock.format;
