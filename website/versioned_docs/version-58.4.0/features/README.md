# Feature catalog

One page per product feature: what it does, how each kind of person uses it, and where the
code and deeper docs live. Use it to see what a Terreno app already ships before you build
something new.

This catalog is an index and doesn't repeat other pages. The exact API is in
[reference](../reference/), the design reasons in [explanation](../explanation/), and the
on-screen steps in the [user guide](../user-guide/). A feature page links to those pages.

## Pages

| Feature | Page | Packages |
| --- | --- | --- |
| AI assistant | [AI.md](AI.md) | `@terreno/ai`, `@terreno/admin-frontend`, `@terreno/api` |

## Add a page

Add a page when a change ships a feature a user or admin can see, or makes a large change to
one. Update the page in the same PR as the code.

1. Name the file after the feature, for example `AI.md` or `FeatureFlags.md`.
2. Use these sections in this order:
   - **Overview:** what the feature is and who it serves, in two or three sentences.
   - **Admin workflow:** what admins set up or manage, and where in the admin panel.
   - **User workflow:** what end users do, in the words they see on screen.
   - **Technical notes:** the packages, options, models, and routes involved, with links to
     reference pages. Leave out what the reference already covers.
   - **Related:** links to the reference, explanation, how-to, and user-guide pages.
3. Leave out a workflow section the feature doesn't have, for example a backend-only
   feature with no user workflow.
4. Add a row to the table above.
