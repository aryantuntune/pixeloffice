import { runSmokeCli } from "../smoke-runner";

const mode = process.argv[2];
const pending = () => new Promise<never>(() => {});
runSmokeCli(async steps => {
  const room = (name: string, action: () => Promise<number> = async () => 4000) => {
    let notify: (code: number) => void = () => {};
    steps.track({
      onLeave(listener: (code: number) => void) { notify = listener; },
      async leave() {
        console.log(`release ${name}`);
        const code = await action();
        notify(code);
        return code;
      },
    });
    return () => notify(1006);
  };
  switch (mode) {
    case "ok":
      room("A"); room("B"); steps.pass("all checks");
      break;
    case "step":
      room("A"); steps.fail("meeting", "step timeout"); steps.pass("elevator");
      break;
    case "hung-cleanup":
      room("A", pending); room("B"); break;
    case "hung-work":
      room("A"); setInterval(() => {}, 5000); return pending();
    case "abort":
      room("A", async () => { throw Error("fixture-private-value"); });
      room("B"); throw Error("fixture-private-value");
    case "early-close": {
      const disconnect = room("A"); disconnect(); disconnect(); room("B"); break;
    }
    case "bad-close":
      room("A", async () => 1006); room("B"); break;
    default:
      throw Error("invalid fixture");
  }
}, { totalMs: 350, cleanupMs: 70 });
