import { config } from "./config.ts";
import { gateway } from "./gateway.ts";

const settings = config();
const server = gateway(settings);
server.listen(settings.port, settings.host, () => {
    console.log("Pratsia gateway listening on", settings.host, settings.port);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => server.close());
}
