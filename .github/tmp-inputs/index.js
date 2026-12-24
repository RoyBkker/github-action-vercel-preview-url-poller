for (const name of ["PLAIN_OMITTED", "PLAIN_EMPTY", "DEFAULT_OMITTED", "DEFAULT_EMPTY"])
  console.log("RESULT", name, JSON.stringify(process.env[`INPUT_${name}`]) ?? "not set");
