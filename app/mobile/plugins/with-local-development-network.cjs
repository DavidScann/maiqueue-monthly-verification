const { withAndroidManifest, withDangerousMod, withAppBuildGradle } = require('expo/config-plugins');
const fs = require('node:fs');
const path = require('node:path');
module.exports = function withLocalDevelopmentNetwork(config) {
  config = withAndroidManifest(config, config => {
    config.modResults.manifest.application[0].$['android:networkSecurityConfig'] = '@xml/network_security_config';
    return config;
  });
  config = withAppBuildGradle(config, config => {
    const marker = '// Saltqueue workspace plugin bundle inputs';
    if (!config.modResults.contents.includes(marker)) {
      config.modResults.contents += `
${marker}
tasks.configureEach { task ->
    if (task.name == 'createBundleReleaseJsAndAssets') {
        task.inputs.dir(new File(rootProject.projectDir, '../../../packages/plugins/dist'))
    }
}
`;
    }
    return config;
  });
  return withDangerousMod(config, ['android', async config => {
    const dir = path.join(config.modRequest.platformProjectRoot, 'app/src/main/res/xml');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'network_security_config.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n  <base-config cleartextTrafficPermitted="false" />\n  <domain-config cleartextTrafficPermitted="true">\n    <domain includeSubdomains="false">localhost</domain><domain includeSubdomains="false">127.0.0.1</domain>\n  </domain-config>\n</network-security-config>\n');
    return config;
  }]);
};
