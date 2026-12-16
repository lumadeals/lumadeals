# Firestore Security Rules — Luma Deals Marketplace (Phase 1)

**OWNER ACTION REQUIRED:** Firebase Console is owner-only. The owner must paste
these rules in Firebase Console → Firestore Database → Rules → Publish.
Until then, seller data relies on whatever rules are currently live — do not
launch sellers publicly before publishing these.

These rules MERGE with the existing rules: keep any existing `match` blocks
(users/wishlist/aiChats etc.) and add/replace the blocks below inside the same
`match /databases/{database}/documents { ... }`.

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    function signedIn() { return request.auth != null; }
    function isAdmin() {
      return signedIn() && request.auth.token.email == 'info.lumadeals@gmail.com';
    }
    function isOwner(uid) { return signedIn() && request.auth.uid == uid; }

    // ---------- Sellers ----------
    match /sellers/{uid} {
      // Public sees only approved sellers; owner + admin see the doc
      allow read: if resource.data.status == 'approved' || isOwner(uid) || isAdmin();
      // A seller creates only their own application, as pending, unverified
      allow create: if isOwner(uid)
        && request.resource.data.status == 'pending'
        && request.resource.data.verified == false
        && request.resource.data.featured == false;
      // Seller edits own profile but can NEVER change status / verified /
      // featured / commissionRate / slug
      allow update: if isAdmin() || (isOwner(uid)
        && request.resource.data.status == resource.data.status
        && request.resource.data.verified == resource.data.verified
        && request.resource.data.featured == resource.data.featured
        && request.resource.data.commissionRate == resource.data.commissionRate
        && request.resource.data.slug == resource.data.slug);
      allow delete: if isAdmin();
    }

    // ---------- Products ----------
    match /products/{productId} {
      // Public: approved or legacy (no status field). Owner seller + admin: all
      allow read: if !('status' in resource.data)
        || resource.data.status == 'approved'
        || isAdmin()
        || (signedIn() && resource.data.sellerId == request.auth.uid);
      // Admin creates anything. Seller creates only own, pending/draft
      allow create: if isAdmin() || (signedIn()
        && request.resource.data.sellerId == request.auth.uid
        && request.resource.data.status in ['pending', 'draft']);
      // Admin edits anything. Seller edits own, cannot self-approve,
      // cannot change ownership
      allow update: if isAdmin() || (signedIn()
        && resource.data.sellerId == request.auth.uid
        && request.resource.data.sellerId == resource.data.sellerId
        && request.resource.data.status in ['pending', 'draft', 'rejected']);
      allow delete: if isAdmin();
    }

    // ---------- Orders ----------
    match /orders/{orderId} {
      allow read: if isAdmin()
        || (signedIn() && resource.data.userId == request.auth.uid)
        || (signedIn() && request.auth.uid in resource.data.sellerIds);
      allow create: if signedIn() && request.resource.data.userId == request.auth.uid;
      // Admin full update. Customer: own order. Seller in sellerIds may
      // update only sellerStatuses (fulfilment) — enforced by field check
      allow update: if isAdmin()
        || (signedIn() && resource.data.userId == request.auth.uid)
        || (signedIn() && request.auth.uid in resource.data.sellerIds
            && request.resource.data.diff(resource.data).affectedKeys()
                 .hasOnly(['sellerStatuses', 'updatedAt']));
      allow delete: if isAdmin();
    }

    // ---------- Notifications ----------
    match /notifications/{noteId} {
      allow read, update: if isAdmin()
        || (signedIn() && resource.data.userId == request.auth.uid);
      allow create: if isAdmin();
      allow delete: if isAdmin();
    }

    // ---------- Reviews ----------
    match /reviews/{reviewId} {
      allow read: if true;
      allow create: if signedIn() && request.resource.data.userId == request.auth.uid;
      allow update, delete: if isAdmin()
        || (signedIn() && resource.data.userId == request.auth.uid);
    }

    // Keep existing blocks below (users/{uid}/wishlist, aiChats, config…)
  }
}
```

## Notes / known limits
- Seller order reads expose the whole order document to any seller in
  `sellerIds` (Firestore has no field-level read). The portal only displays
  the seller's own items, but a technical seller could read co-sellers' items
  and the customer address (needed for fulfilment anyway). Phase 2: split
  per-seller allocation docs.
- `products` public read keeps legacy behaviour (no status = visible) so the
  existing catalogue never breaks.
- Admin identity is the single email `info.lumadeals@gmail.com`, matching the
  existing admin panel account.
