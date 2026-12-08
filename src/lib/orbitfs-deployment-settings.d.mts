export type DeploymentSettings={framework:"sveltekit";installCommand:"npm ci";buildCommand:"npm run build";nodeVersion:"22.x"};
export function resolveDeploymentSettings(files:unknown,settings:unknown,kind:"base"|"engine"):DeploymentSettings;
export function deploymentSettingsMatch(files:unknown,artifact:unknown,record:unknown,kind:"base"|"engine"):boolean;
