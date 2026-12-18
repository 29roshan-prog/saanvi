export const getServerDomain = async (): Promise<string> => {
  const domain = process.env.SERVER_DOMAIN || '';
  if (!domain) throw new Error('SERVER_DOMAIN not set');
  console.log(`[Domain] Using: https://${domain}`);
  return domain;
};
