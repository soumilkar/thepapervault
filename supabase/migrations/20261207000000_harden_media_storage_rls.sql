-- Harden 'media' bucket read RLS policy so cross-user reads only expose public image files
-- and never internal JSON/lockout/security-question files (e.g. _vault_lockout/*.json).
DROP POLICY IF EXISTS "media authenticated read" ON storage.objects;
CREATE POLICY "media authenticated read" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'media'
    AND (
      auth.uid()::text = (storage.foldername(name))[1]
      OR (
        name NOT LIKE '\_%'
        AND name !~ '(^|/)_'
        AND name ~* '\.(jpg|jpeg|png|webp|gif)$'
      )
    )
  );
