// Builds dh0/program: node build.js <folder of vasmm68k_mot and vlink>
const { execFileSync } = require("child_process");
const { readFileSync, writeFileSync, unlinkSync } = require("fs");
const { join } = require("path");

const run = (name, ...args) =>
  execFileSync(join(process.argv[2], name), args, { cwd: __dirname });
const program = join(__dirname, "dh0", "program");

run(
  "vasmm68k_mot",
  ..."-m68000 -Fhunk -linedebug -quiet -o program.o program.s".split(" ")
);
run("vlink", ..."-bamigahunk -Bstatic -o dh0/program program.o".split(" "));
unlinkSync(join(__dirname, "program.o"));

// vasm writes the absolute path of the source: replace it with a relative one
const data = readFileSync(program);
const source = join(__dirname, "program.s");
for (let i; (i = data.indexOf(source)) >= 0; ) {
  data.fill(0, i, i + source.length);
  data.write("program.s", i);
}
writeFileSync(program, data);
