import { POSTCARD_LETTERS_PATH } from '../asset-routes.ts'

// The front of the postcard: on the banner, in the envelope and on the page's
// first screen. Put it inside an element with class "card".
export const POSTCARD_PART_05_COVER = `  function cover() {
    const side = el('side'), pic = el('pic')
    pic.append(
      skyline(42, 'dusk', { w: 150, h: 100, tall: .62 }),
      txt(el('k', 'Yearly postcard from'), el('gap'), letters('the city', 88, 25, '${POSTCARD_LETTERS_PATH}')),
    )
    side.append(pic)
    return side
  }

`
