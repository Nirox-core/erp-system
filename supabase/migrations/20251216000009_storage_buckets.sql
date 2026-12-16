-- Private Supabase Storage buckets (signed URLs from server only)

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('product-images', 'product-images', false, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('marketplace-invoices', 'marketplace-invoices', false, 20971520, ARRAY['application/pdf']),
  ('quotation-pdfs', 'quotation-pdfs', false, 20971520, ARRAY['application/pdf']),
  ('shipping-labels', 'shipping-labels', false, 10485760, ARRAY['application/pdf', 'image/png'])
ON CONFLICT (id) DO NOTHING;

-- Tenant-scoped object paths: {tenant_id}/...
CREATE POLICY product_images_tenant ON storage.objects
  FOR ALL
  USING (
    bucket_id = 'product-images'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  )
  WITH CHECK (
    bucket_id = 'product-images'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  );

CREATE POLICY marketplace_invoices_tenant ON storage.objects
  FOR ALL
  USING (
    bucket_id = 'marketplace-invoices'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  )
  WITH CHECK (
    bucket_id = 'marketplace-invoices'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  );

CREATE POLICY quotation_pdfs_tenant ON storage.objects
  FOR ALL
  USING (
    bucket_id = 'quotation-pdfs'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  )
  WITH CHECK (
    bucket_id = 'quotation-pdfs'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  );

CREATE POLICY shipping_labels_tenant ON storage.objects
  FOR ALL
  USING (
    bucket_id = 'shipping-labels'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  )
  WITH CHECK (
    bucket_id = 'shipping-labels'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
  );