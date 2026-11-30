import * as Joi from 'joi';
import { getAcceptedMediaOrigins, getUserMediaOrigin } from '@/constants';

/**
 * The checks POST /profiles applies to a profile's banners and website. The
 * identity mirror applies the same ones to profile documents, so a value
 * the API refuses can't reach 6529.io's rows from the chain either.
 */

const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
const BANNER_IMAGE_EXTENSION_REGEX = /\.(png|jpeg|jpg|gif|webp)$/i;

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
    if (
      getAcceptedMediaOrigins().some((origin) => value.startsWith(`${origin}/`))
    ) {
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

export const ProfileWebsiteSchema = Joi.string().uri().optional().messages({
  'string.uri': `Please enter a valid website link, starting with 'http://' or 'https://'.`
});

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
