export async function applyEmulation(page, viewport, settings) {
  const cdp = await page.context().newCDPSession(page);
  const { deviceScaleFactor = 1, isMobile = false, hasTouch, userAgent, reducedMotion } = settings;
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor, mobile: isMobile });
  if (hasTouch !== undefined) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: hasTouch });
  if (userAgent) await cdp.send("Emulation.setUserAgentOverride", { userAgent });
  if (reducedMotion) await page.emulateMedia({ reducedMotion });
}
