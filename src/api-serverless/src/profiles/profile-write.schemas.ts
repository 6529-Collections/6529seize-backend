import * as Joi from 'joi';
import { getAcceptedMediaOrigins, getUserMediaOrigin } from '@/constants';
import { isMediaHostUrl } from '@/api/profiles/profile-picture-url';

/**
 * The checks POST /profiles applies to a profile's banners and website. The
 * identity mirror applies the same ones to profile documents, so a value
 * the API refuses can't reach 6529.io's rows from the chain either.
 */

const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
/** Any CSS hex colour: #rgb, #rgba, #rrggbb or #rrggbbaa. */
const CSS_HEX_COLOR_REGEX =
  /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const BANNER_IMAGE_EXTENSION_REGEX = /\.(png|jpeg|jpg|gif|webp)$/i;

/** A URL on an accepted media host: the host part of the banner check. */
export function isMediaHostBannerUrl(value: string): boolean {
  return getAcceptedMediaOrigins().some((origin) =>
    value.startsWith(`${origin}/`)
  );
}

/**
 * Whether a banner value is safe to show whatever its form: a hex colour,
 * or a URL on an accepted media host, checked exactly (`isMediaHostUrl`:
 * scheme and host, no userinfo, port or whitespace). The banner check below
 * asks more of a new value (six digits, an image file, the pair); this is
 * the part that keeps other hosts and other kinds of value out.
 */
export function isSafeProfileBannerValue(value: string): boolean {
  return CSS_HEX_COLOR_REGEX.test(value) || isMediaHostUrl(value);
}

/** A hex colour, or an image on an accepted media host. */
export const ProfileBanner1Schema = Joi.string()
  .optional()
  .allow(null)
  .custom((value, helpers) => {
    if (value === null || value === undefined) {
      return value;
    }
    if (HEX_COLOR_REGEX.test(value)) {
      return value;
    }
    if (isMediaHostBannerUrl(value)) {
      if (!BANNER_IMAGE_EXTENSION_REGEX.test(value)) {
        return helpers.message({
          custom: `Banner URL must end with .png, .jpeg, .jpg, webp, or .gif`
        });
      }
      return value;
    }
    return helpers.message({
      custom: `Banner must be either a hex color code (e.g., #0f3BAc) or an image URL starting with ${getUserMediaOrigin()}/`
    });
  });

export const ProfileBanner2Schema = Joi.string().optional().allow(null);

const WEBSITE_MESSAGE = `Please enter a valid website link, starting with 'http://' or 'https://'.`;

const HTTP_URI = Joi.string().uri({ scheme: ['http', 'https'] });
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * An http or https link, its scheme in any case: the link with its scheme
 * in lower case passes Joi's http(s) URI check (whose other checks are
 * written for a lower-case scheme), and `new URL` reads it as http or https
 * with a host. So `HTTPS://example.org` passes, as `https://example.org`
 * does, and `HTTPS:///example.org` fails, as `https:///example.org` does.
 */
export function isHttpWebsite(value: string): boolean {
  const lowered = value.replace(URI_SCHEME, (scheme) => scheme.toLowerCase());
  if (HTTP_URI.validate(lowered).error) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname !== ''
    );
  } catch {
    return false;
  }
}

/** An http or https link, its scheme in any case; no other scheme. */
export const ProfileWebsiteSchema = Joi.string()
  .custom((value: string, helpers) =>
    isHttpWebsite(value) ? value : helpers.error('string.uri')
  )
  .optional()
  .messages({ 'string.uri': WEBSITE_MESSAGE });

interface ProfileBanners {
  readonly banner_1?: string | null;
  readonly banner_2?: string | null;
}

/**
 * The two banners together: two hex colours (a gradient), one image with
 * no second banner, or none.
 */
export const checkProfileBannerPair: Joi.CustomValidator<ProfileBanners> = (
  value,
  helpers
) => {
  const { banner_1, banner_2 } = value;

  if (banner_1 === null || banner_1 === undefined) {
    if (banner_2 !== null && banner_2 !== undefined) {
      return helpers.message({
        custom: `Banner 2 must be null or missing when banner 1 is not set`
      });
    }
    return value;
  }

  if (HEX_COLOR_REGEX.test(banner_1)) {
    if (banner_2 === null || banner_2 === undefined) {
      return helpers.message({
        custom: `Banner 2 is required when banner 1 is a hex color`
      });
    }
    if (!HEX_COLOR_REGEX.test(banner_2)) {
      return helpers.message({
        custom: `Banner 2 must be a valid hex color code (e.g., #0f3BAc) when banner 1 is a hex color`
      });
    }
    return value;
  }

  if (banner_2 !== null && banner_2 !== undefined) {
    return helpers.message({
      custom: `Banner 2 must be null or missing when banner 1 is a URL`
    });
  }

  return value;
};

/** The banners of a profile write on their own, checked as POST /profiles checks them. */
export const ProfileBannersSchema: Joi.ObjectSchema<ProfileBanners> =
  Joi.object<ProfileBanners>({
    banner_1: ProfileBanner1Schema,
    banner_2: ProfileBanner2Schema
  }).custom(checkProfileBannerPair);
