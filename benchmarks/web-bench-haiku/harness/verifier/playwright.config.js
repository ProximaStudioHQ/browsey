const {devices}=require('@playwright/test');
module.exports={testDir:'./test', timeout:12000, expect:{timeout:3000}, retries:0, workers:2,
  reporter:[['json',{outputFile:process.env.OUT_JSON}]],outputDir:process.env.PW_OUTPUT,
  use:{...devices['Desktop Chrome'], baseURL:process.env.BASE_URL, launchOptions:{executablePath:process.env.CHROME_EXE}}};
