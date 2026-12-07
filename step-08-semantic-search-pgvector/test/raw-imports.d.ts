// Vite's ?raw suffix imports a file's text as a string. The retrieval test
// uses it to read the policy files and the question set inside workerd, which
// has no file system.
declare module "*?raw" {
  const text: string;
  export default text;
}
