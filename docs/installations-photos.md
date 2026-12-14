# Adding or removing "Our Work" photos

This covers the "Our Work" photo gallery on the website (the installation
photos — not the artwork/auction pieces, those are a separate process).

## To add a photo

1. Upload the photo to the shared **"MAS Installation Photos"** Google Drive
   folder. You don't need to do anything extra to share that specific photo —
   it's already set up so anything placed in that folder is viewable the
   moment it's uploaded.
2. Open the photo in Drive, click **Share**, and copy its link.
3. Open the **"Installations"** tab in the Mobile Art Services spreadsheet
   and add a new row:
   - **Photo Link** — the link you just copied
   - **Caption** — optional. Leave it blank if you don't have one yet; the
     site just won't show a caption for that photo.
   - **Order** — a number controlling where it appears (lower numbers show
     first).
   - **Show** — type `TRUE`.

**Nothing on the website changes yet.** Adding the row only queues the photo
up — the site updates the next time Phil runs the sync.

### Before you add a photo, please check it for:
- Visible house numbers or street signs
- People's faces, especially children
- Personal/family photos (e.g. photos displayed inside picture frames on the
  wall)

If any of those are in the shot, please make sure the client whose home it
is has actually said it's okay to show the photo publicly before adding it.
When in doubt, leave it out and ask first.

## To remove a photo

Find its row on the **Installations** tab and change **Show** to `FALSE`.
Don't delete the row — leaving it there (just hidden) keeps a record of it
for later. The photo comes down from the site the next time Phil runs the
sync.
