import { redirect } from "@sveltejs/kit";
import { HTTPStatus } from "$lib/requests";

import { fetchAndCacheWhoami } from "$lib/services/accounts";

export const load = async ({ url }) => {
  const data = await fetchAndCacheWhoami();
  if (!data) {
    redirect(HTTPStatus.TEMPORARY_REDIRECT, `/login?next=${url.pathname}`);
  }
};
