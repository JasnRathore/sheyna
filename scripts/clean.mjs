import { rmSync } from "node:fs";
import path from "node:path";

rmSync(path.resolve("dist"), { recursive: true, force: true });
