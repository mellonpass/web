import { fetchAndCacheWhoami } from "$lib/services/accounts";

export const load = async () => {
  let render = true;

  const data = await fetchAndCacheWhoami();
  if (data) {
    await window.location.assign("/");
    render = false;
  }

  return {
    render: render,
  };
};
