import type { CameraMovement, VideoRestyleKey } from './ffmpegStudio.ts';

export interface VideoTemplateItem {
  id: string;
  name: string;
  category:
    | 'Viral Dance & Trending Motion'
    | 'Character Transformations'
    | 'Beauty & Glamour'
    | 'Miniature World'
    | 'Commercial Mini-Apps';
  badge: string;
  description: string;
  promptTemplate: string;
  camera: CameraMovement;
  defaultAspectRatio: string;
  defaultDurationSec: number;
  audioCue: string;
  vfx?: string;
  restyle?: VideoRestyleKey;
  requiresPhoto: boolean;
}

export interface ImageTemplateItem {
  id: string;
  name: string;
  description: string;
  aspectRatio: string;
  promptTemplate: string;
}

export const VIDEO_TEMPLATES: VideoTemplateItem[] = [
  // Viral Dance & Trending Motion
  {
    id: 'hip-hop-groove',
    name: 'Hip-Hop Groove',
    category: 'Viral Dance & Trending Motion',
    badge: 'Dance',
    description: 'Dynamic urban street choreography with kinetic handheld energy and stage spotlights.',
    promptTemplate: 'Dynamic hip-hop dance performance in a neon-lit urban studio with crisp stage rim lighting and energetic motion: {{subject}}',
    camera: 'handheld-tracking',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'footsteps upbeat hip-hop rhythm beat',
    requiresPhoto: true,
  },
  {
    id: 'shuffle-dance',
    name: 'Shuffle Dance',
    category: 'Viral Dance & Trending Motion',
    badge: 'Viral',
    description: 'High-tempo footwork shuffle on a glossy reflective floor with rhythmic camera pulses.',
    promptTemplate: 'High-energy shuffle dance routine on a polished dark reflective studio floor with warm amber spotlights: {{subject}}',
    camera: 'low-angle-hero',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'dance footsteps rhythmic electronic beat',
    requiresPhoto: true,
  },
  {
    id: 'cyberpunk-walk',
    name: 'Cyberpunk Walk',
    category: 'Viral Dance & Trending Motion',
    badge: 'Trending',
    description: 'Confident slow-motion runway stride through rain-soaked holographic streets.',
    promptTemplate: 'Confident slow-motion cinematic walk down a rain-slicked futuristic cyberpunk boulevard with glowing amber and neon signage: {{subject}}',
    camera: 'slow-push-in',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 6,
    audioCue: 'city rain cyberpunk synth hum',
    vfx: 'anamorphic-film',
    requiresPhoto: true,
  },
  {
    id: 'stage-spotlight',
    name: 'Stage Spotlight',
    category: 'Viral Dance & Trending Motion',
    badge: 'Concert',
    description: 'Arena concert reveal with volumetric haze beams and 360-degree hero orbit.',
    promptTemplate: 'Dramatic arena stage performance bathed in golden volumetric spotlight beams and floating haze: {{subject}}',
    camera: '360-orbit',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'cinematic synth swell concert atmosphere',
    vfx: 'volumetric-lighting',
    requiresPhoto: true,
  },

  // Character Transformations
  {
    id: 'muscle-physique',
    name: 'Muscle Physique',
    category: 'Character Transformations',
    badge: 'Transform',
    description: 'Heroic athletic physique transformation with dramatic sculpted gym rim light.',
    promptTemplate: 'Cinematic athletic physique reveal under dramatic sculpted overhead gym rim lighting, crisp studio contrast: {{subject}}',
    camera: 'low-angle-hero',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'cinematic impact deep bass swell',
    vfx: 'volumetric-lighting',
    requiresPhoto: true,
  },
  {
    id: 'mech-suit-armor',
    name: 'Mech Suit Armor',
    category: 'Character Transformations',
    badge: 'Sci-Fi VFX',
    description: 'Nanotech titanium exo-armor assembly locking into place with glowing seams.',
    promptTemplate: 'High-tech brushed titanium and obsidian sci-fi mech exo-armor suit locking around the hero with glowing amber plasma vents: {{subject}}',
    camera: '360-orbit',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 6,
    audioCue: 'metallic impact futuristic synth hum',
    vfx: 'particles',
    requiresPhoto: true,
  },
  {
    id: 'red-carpet-celebrity',
    name: 'Red Carpet Celebrity',
    category: 'Character Transformations',
    badge: 'Glamour',
    description: 'Black-tie premiere arrival flanked by warm camera flashes and velvet ropes.',
    promptTemplate: 'Luxury Hollywood film premiere red carpet arrival in bespoke evening couture, sparkling camera flashes and shallow cinema bokeh: {{subject}}',
    camera: 'slow-push-in',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'city crowd cinema ambience',
    vfx: 'anamorphic-film',
    requiresPhoto: true,
  },
  {
    id: 'luxury-supercar-reveal',
    name: 'Luxury Supercar Reveal',
    category: 'Character Transformations',
    badge: 'Luxury',
    description: 'Matte-obsidian hypercar rolling out of atmospheric mist with gleaming LED headlights.',
    promptTemplate: 'Stepping beside a matte-obsidian luxury hypercar on a twilight penthouse helipad with warm golden reflections: {{subject}}',
    camera: 'aerial-drone',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 6,
    audioCue: 'deep engine rumble cinematic pad',
    vfx: 'anamorphic-film',
    requiresPhoto: true,
  },

  // Beauty & Glamour
  {
    id: 'high-fashion-runway',
    name: 'High-Fashion Runway',
    category: 'Beauty & Glamour',
    badge: 'Editorial',
    description: 'Paris couture runway walk with razor-sharp spotlight tracking and editorial grading.',
    promptTemplate: 'Paris haute couture runway walk in architectural designer fashion, razor-sharp overhead runway lights and glossy obsidian catwalk: {{subject}}',
    camera: 'handheld-tracking',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'footsteps upbeat fashion runway pulse',
    requiresPhoto: true,
  },
  {
    id: 'angel-wings',
    name: 'Angel Wings',
    category: 'Beauty & Glamour',
    badge: 'Fantasy',
    description: 'Luminous feathered wings unfurling in golden hour volumetric light and floating dust motes.',
    promptTemplate: 'Ethereal luminous feathered angel wings unfurling behind the subject in warm golden hour volumetric sunbeams and floating embers: {{subject}}',
    camera: 'pull-out',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 6,
    audioCue: 'warm wind cinematic celestial pad',
    vfx: 'volumetric-lighting',
    requiresPhoto: true,
  },
  {
    id: 'cinematic-rain-mist',
    name: 'Cinematic Rain & Mist',
    category: 'Beauty & Glamour',
    badge: 'Moody',
    description: 'Slow-motion backlit rainfall with atmospheric mist and warm tungsten bokeh.',
    promptTemplate: 'Atmospheric backlit night rainfall with silver mist, glistening droplets, and warm tungsten amber streetlights in 35mm cinema grain: {{subject}}',
    camera: 'slow-push-in',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 6,
    audioCue: 'gentle rain storm ambient',
    restyle: '35mm-cinema',
    requiresPhoto: true,
  },
  {
    id: 'studio-monochrome-portrait',
    name: 'Studio Monochrome Portrait',
    category: 'Beauty & Glamour',
    badge: 'Portrait',
    description: 'Timeless silver-gelatin black & white studio portrait with sculptural key lighting.',
    promptTemplate: 'Iconic silver-gelatin fine-art monochrome studio portrait, sculptural Rembrandt key lighting, subtle slow breathing motion: {{subject}}',
    camera: 'slow-push-in',
    defaultAspectRatio: '3:4',
    defaultDurationSec: 5,
    audioCue: 'minimalist warm studio ambience',
    requiresPhoto: true,
  },

  // Miniature World
  {
    id: 'tiny-toy-diorama',
    name: 'Tiny Toy Diorama',
    category: 'Miniature World',
    badge: 'Macro',
    description: 'Handcrafted miniature tabletop diorama world with macro tilt-shift lens optics.',
    promptTemplate: 'Macro tilt-shift photograph of a handcrafted tiny toy diorama world with miniature artisans and warm workshop lamps: {{subject}}',
    camera: 'aerial-drone',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
    audioCue: 'playful warm ambient workshop',
    requiresPhoto: true,
  },
  {
    id: 'tilt-shift-city',
    name: 'Tilt-Shift City',
    category: 'Miniature World',
    badge: 'Diorama',
    description: 'Miniature bustling metropolis seen from above with dreamy shallow tilt-shift blur.',
    promptTemplate: 'Aerial tilt-shift miniature city skyline at golden hour, tiny glowing streets and bustling toy-like traffic: {{subject}}',
    camera: 'pan-right',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 6,
    audioCue: 'distant city ambient breeze',
    requiresPhoto: false,
  },

  // Commercial Mini-Apps
  {
    id: 'one-click-product-promo',
    name: '1-Click Product Promo',
    category: 'Commercial Mini-Apps',
    badge: 'Commercial',
    description: 'Luxury tabletop product reveal with 360 orbit lighting and studio reflections.',
    promptTemplate: 'Luxury commercial studio product hero shot on dark travertine stone pedestal, warm burnished bronze rim lighting, ultra-sharp detail: {{subject}}',
    camera: '360-orbit',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 6,
    audioCue: 'luxury commercial cinematic pad',
    vfx: 'volumetric-lighting',
    requiresPhoto: true,
  },
  {
    id: 'birthday-party-celebration',
    name: 'Birthday & Party Celebration',
    category: 'Commercial Mini-Apps',
    badge: 'Mini-App',
    description: 'Festive golden sparklers, confetti drift, and warm celebratory candlelight glow.',
    promptTemplate: 'Joyful luxury birthday celebration scene with golden sparklers, floating warm bokeh lights, and festive champagne toast atmosphere: {{subject}}',
    camera: 'pull-out',
    defaultAspectRatio: '9:16',
    defaultDurationSec: 5,
    audioCue: 'festive warm ambient celebration',
    vfx: 'particles',
    requiresPhoto: true,
  },
  {
    id: 'real-estate-walkthrough',
    name: 'Real Estate Walkthrough',
    category: 'Commercial Mini-Apps',
    badge: 'Architecture',
    description: 'Smooth architectural gimbal glide through sunlit luxury interior spaces.',
    promptTemplate: 'Ultra-clean architectural gimbal walkthrough of a modern warm-minimalist luxury residence with floor-to-ceiling golden sunset light: {{subject}}',
    camera: 'fpv-pov',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 7,
    audioCue: 'calm luxury architectural ambience',
    requiresPhoto: true,
  },
];

export const IMAGE_TEMPLATES: ImageTemplateItem[] = [
  {
    id: 'character-sheet',
    name: 'Character Sheet',
    description: 'Multi-angle studio character turnaround (front, side, 3/4) for consistent Fusion reference.',
    aspectRatio: '16:9',
    promptTemplate: 'Professional film production character turnaround reference sheet showing front, 3/4, and side profile views on neutral dark studio backdrop, consistent outfit and facial detail: {{prompt}}',
  },
  {
    id: 'storyboard-grid',
    name: 'Storyboard Grid',
    description: '4-panel cinematic director storyboard grid ready for Cinegen C1 Storyboard-to-Video.',
    aspectRatio: '16:9',
    promptTemplate: '4-panel cinematic film storyboard grid with clean dark borders showing Wide Establishing, Medium Action, Over-the-Shoulder, and Close-Up shots: {{prompt}}',
  },
  {
    id: 'background-concept',
    name: 'Background Concept',
    description: 'Atmospheric environment matte painting for set design and Background Replacement.',
    aspectRatio: '21:9',
    promptTemplate: 'Ultra-wide cinematic film environment concept matte painting, epic depth, volumetric lighting, rich atmospheric perspective, no foreground characters: {{prompt}}',
  },
  {
    id: 'product-mockup',
    name: 'Product Mockup',
    description: 'Commercial studio hero photography ready for Growth Studio ads and 1-Click Promo.',
    aspectRatio: '1:1',
    promptTemplate: 'Commercial studio luxury product photography on dark slate and warm espresso wood pedestal, crisp specular highlights, clean minimalist composition: {{prompt}}',
  },
];
