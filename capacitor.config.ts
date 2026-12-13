const config = {
  appId: 'com.waqaspos.waqaschat',
  appName: 'WAQAS CHAT',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
  plugins: {
    WaqasNearby: {
      serviceId: 'com.waqaspos.waqaschat.nearby',
      multipeerServiceType: 'waqas-nearby',
      bleServiceUuid: '77617161-7363-6861-742d-6e6561720001',
    },
  },
};

export default config;
