import React from 'react';

/**
 * The built-in-account rows of the Profile panel — NATIVE placeholder. The
 * web build resolves `LocalAccountSection.web.tsx` instead.
 *
 * Built-in accounts (a self-hosted BBS) are a web feature: on native the
 * account system is always Firebase, so ProfilePanel never renders this. It
 * exists so the one ProfilePanel compiles for both platforms without pulling
 * the form, or the code behind it, into the Android bundle.
 */
export const LocalAccountSection: React.FC = () => null;
