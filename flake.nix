{
  description = "Browser-only live LaTeX diff web demo for difftexr";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      # Calls `f` with the package set of each supported system.
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.binaryen
            pkgs.cargo
            pkgs.clippy
            pkgs.lld
            pkgs.nodejs
            pkgs.rustc
            pkgs.rustfmt
            pkgs.wasm-bindgen-cli
            pkgs.wasm-pack
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
