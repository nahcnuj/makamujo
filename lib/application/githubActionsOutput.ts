import { appendFileSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * Resolve the GitHub Actions output file path only when it is safely scoped to
 * the runner temp directory. GITHUB_OUTPUT is runner-controlled, but CodeQL
 * treats it as an uncontrolled path; constraining it prevents path traversal.
 */
export const resolveGithubOutputPath = (
  env: NodeJS.ProcessEnv,
): string | undefined => {
  const outputPath = env.GITHUB_OUTPUT;
  const runnerTemp = env.RUNNER_TEMP;
  if (
    outputPath === undefined ||
    outputPath.length === 0 ||
    runnerTemp === undefined ||
    runnerTemp.length === 0
  ) {
    return undefined;
  }
  const resolvedOutput = resolve(outputPath);
  const resolvedTemp = resolve(runnerTemp);
  if (!resolvedOutput.startsWith(`${resolvedTemp}${sep}`)) {
    return undefined;
  }
  return resolvedOutput;
};

export const appendGithubOutput = (
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
): boolean => {
  const outputPath = resolveGithubOutputPath(env);
  if (outputPath === undefined) return false;
  appendFileSync(outputPath, `${name}=${value}\n`);
  return true;
};
