// Keep real case failures separate from missing coverage or a failed browser
// lifecycle. A failed first engine must not prevent a report for the next.
export async function runBrowsers(engines, requested, { groups, run, record }, output = console) {
  const planned = groups.reduce((n, [, , sizes]) => n + sizes.length, 0);
  if (!requested.length || !planned || groups.some(([, , sizes]) => !sizes.length)) {
    output.error("No browser checks scheduled for a requested engine or group");
    return false;
  }
  for (const [, name, sizes] of groups) {
    output.log("Plan", name, sizes.map(([w, h]) => `${w}x${h}`).join(", "));
  }
  let allPassed = true;
  for (const engine of new Set(requested)) {
    let passed = 0, failed = 0, complete = false;
    let browser;
    try {
      browser = await engines.get(engine).launch({ timeout: 15000 });
      output.log("Browser", engine, browser.version(), process.platform, process.arch);
      for (const [check, action, sizes] of groups) {
        for (const [width, height] of sizes) {
          const label = `${engine} ${width}x${height} ${action}`;
          try {
            const report = await run(browser, { width, height }, check, action);
            if (typeof report !== "string" || !report.trim()) throw Error("Missing case result");
            output.log("PASS", label, report);
            passed++;
          } catch (error) {
            output.error("FAIL", label, error);
            failed++;
          }
        }
      }
      complete = passed + failed === planned;
    } catch (error) {
      output.error(browser ? `Interrupted ${engine}` :
        `Cannot launch ${engine}. Install it with npx playwright install ${engine}`, error);
    } finally {
      try {
        await browser?.close();
      } catch (error) {
        output.error("Cannot close", engine, error);
        complete = false;
      }
    }
    const status = !complete ? "INCOMPLETE" : failed ? "FAIL" : "PASS";
    output.log(`SUMMARY ${status} ${engine} planned=${planned} executed=${passed + failed} passed=${passed} failed=${failed}`);
    record?.({ engine, status, planned, executed: passed + failed, passed, failed });
    if (!complete || failed) allPassed = false;
  }
  return allPassed;
}
