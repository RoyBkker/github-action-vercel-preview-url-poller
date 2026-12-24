const http = require("http");
const https = require("https");

https.request = (options, callback) => {
  if (options.hostname !== "api.vercel.com") {
    throw new Error(`Unexpected request to ${options.hostname}`);
  }
  return http.request(
    {
      ...options,
      protocol: "http:",
      host: undefined,
      hostname: "127.0.0.1",
      port: process.env.FAKE_API_PORT,
      agent: undefined,
    },
    callback,
  );
};
