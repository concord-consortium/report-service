// jest 24's node environment runs tests in a fresh context without Node's fetch API; the
// ForeverLearning client and its stub tests need the real one.
const NodeEnvironment = require("jest-environment-node");

class Node22Environment extends NodeEnvironment {
  async setup() {
    await super.setup();
    for (const name of ["fetch", "Response", "Request", "Headers", "AbortController", "ReadableStream"]) {
      this.global[name] = globalThis[name];
    }
  }
}

module.exports = Node22Environment;
