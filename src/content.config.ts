import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const projects = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/projects' }),
  schema: z.object({
    title: z.string(),
    status: z.string(),            // "Shipped", "Shipped + Concept", "Concept"
    order: z.number(),
    summary: z.string(),           // card copy on the home page
    media: z.object({
      type: z.enum(['video', 'image']),
      src: z.string(),
      poster: z.string().optional(),
      alt: z.string(),
    }),
    role: z.string(),
    timeline: z.string(),
    team: z.string(),
    platform: z.string(),
    protected: z.boolean().default(true),
  }),
});

export const collections = { projects };
