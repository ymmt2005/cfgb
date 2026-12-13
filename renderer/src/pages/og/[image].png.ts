import type { APIRoute } from "astro";
import { loadSite } from "../../lib/load-site.mjs";
import { siteImageFor, siteImageRoute, socialImageFor, socialImageRoute } from "../../lib/social-images.mjs";

const name = (route: string) => route.slice("/og/".length, -".png".length);

export function getStaticPaths() {
  const { posts, site } = loadSite();
  return [
    ...posts.map((post) => ({ params: { image: name(socialImageRoute(post)) }, props: { id: post.id } })),
    ...Object.keys(site.locales).map((locale) => ({ params: { image: name(siteImageRoute(locale)) }, props: { locale } })),
  ];
}

export const GET: APIRoute = async ({ props }) => {
  const image = await (props.id ? socialImageFor(props.id) : siteImageFor(props.locale));
  return new Response(new Uint8Array(image.bytes), { headers: { "Content-Type": image.type } });
};
