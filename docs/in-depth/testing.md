# Testing

Automated testing helps prevent regressions and reproduce complex failure
scenarios for bug fixing or feature implementation. This project comes with
support for both unit and integration testing with your Screeps code.

You can read more about [unit and integration testing on
Wikipedia](https://en.wikipedia.org/wiki/Test-driven_development).

This documentation will cover the testing setup for those already familiar with
the process of test driven design.

## Running Tests

Use `npm ci` to install the locked dependencies, then:

```
npm test               # type-check, build locally, run the sandbox tests
npm run test-unit      # rebuild and run the sandbox tests
npm run smoke          # test the existing dist/main.js without rebuilding
```

The sandbox loads the actual bundle and exercises startup, active task
dispatch, stale creep Memory cleanup, module exports, and shard-specific
cold-start scheduling. Normal builds and tests do not upload code, even
when `DEST` is set in the shell. `npm run audit` optionally checks for mapped
source files with the JS repository checked out as a sibling; it is not a
behavioral or integration test.

## Integration Testing

### Installing Screeps Server Mockup

Before starting to use integration testing, you must install [screeps-server-mockup](https://github.com/screepers/screeps-server-mockup) to your project.
Please view that repository for more instruction on installation.

```bash
# Using yarn:
yarn add -D screeps-server-mockup
# Using npm
npm install --save-dev screeps-server-mockup
```

You will also need to wire up the optional Mocha integration tests. They are
not part of the default `npm test` gate.

In `package.json`, add a new `test-integration` script and add the new integration testing to the main `test` script.

```json
  "scripts": {
    "test": "npm run test-unit && npm run test-integration",
    "test-integration": "npm run build && mocha test/integration/**/*.ts",
  }
```

Now you can run integration tests by using the `test-integration` script or run both unit and integration tests using the `test` script.

### Integration Testing with Screeps Server Mockup

Integration testing is for code that depends heavily on having a full game
environment. Integration tests are completely representative of the real game
(in fact they run with an actual Screeps server). This comes at the cost of
performance and very involved setup when creating specific scenarios.

Server testing support is implemented via
[screeps-server-mockup](https://github.com/screepers/screeps-server-mockup). View
this repository for more information on the API.

By default the test helper will create a "stub" world with a 3x3 grid of rooms
with sources and controllers. Additionally it spawns a bot called "player"
running the compiled main.js file from this repository.

It falls on the user to properly set up preconditions using the
screeps-server-mockup API. Importantly, most methods exposed with this API are
asynchronous, so using them requires frequent use of the `await` keyword to get
a result and ensure order of execution. If you find that some of your
preconditions don't seem to take effect, or that you receive a Promise object
rather than an expected value, you're likely missing `await` on an API method.

Finally, please note that screeps-server-mockup, and this repo by extension,
come with a specific screeps server version at any given time. It's possible
that either your local package.json, or the screeps-server-mockup package itself
are out of date and pulling in an older version of the [screeps
server](https://github.com/screeps/screeps). If you notice that test environment
behavior differs from the MMO server, ensure that all of these dependencies are
correctly up to date.
